import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventsTable } from "../../temporal/store/schema.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDeploy, seedUser, skillSpec } from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore, type SkillDraftTarget } from "../store/drafts.js";
import { type RequestDraftDeps, requestDraft } from "./request-draft.js";
import type { SkillDraftState } from "./state.js";

const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const unfinished: Extract<SkillDraftState, { status: "authoring" }> = {
  status: "authoring",
  taskId: null,
  findings: [],
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let ownerUserId: string;
const draftStore = new DrizzleSkillDraftStore();
const relay = { wake: vi.fn(() => Promise.resolve()) };
const getConversation = vi.fn<RequestDraftDeps["agentStore"]["getConversation"]>();
const listTurnChats = vi.fn<RequestDraftDeps["transportStore"]["listTurnChats"]>();
const PRIVATE_CHAT = {
  channelType: "telegram",
  platformAddress: "1",
  identityMode: "mapped",
} as const;
const getRepoByName = vi.fn<RequestDraftDeps["codingStore"]["getRepoByName"]>();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  ownerUserId = await seedUser(db);
  getRepoByName.mockResolvedValue({} as never);
  getConversation.mockResolvedValue(conversation());
  listTurnChats.mockResolvedValue([PRIVATE_CHAT]);
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

function conversation(over: { userId?: string; isPrivate?: boolean } = {}) {
  return {
    id: "c1",
    userId: ownerUserId,
    profileId: "p1",
    isPrivate: true,
    cooldownState: null,
    voiceMode: null,
    ...over,
  };
}

function deps(over: Partial<RequestDraftDeps> = {}): RequestDraftDeps {
  return {
    runInTx: tx,
    draftStore,
    owedEvents: new DrizzleOwedEventStore(),
    relay,
    codingStore: { getRepoByName },
    agentStore: { getConversation },
    transportStore: { listTurnChats },
    ownerUserId,
    sandboxConfigured: true,
    userTimezone: "Europe/London",
    ...over,
  };
}

function ask(key: string, spec = skillSpec(), over: Partial<RequestDraftDeps> = {}) {
  return requestDraft(deps(over), {
    conversationId: "c1",
    turnId: "t1",
    spec,
    idempotencyKey: key,
  });
}

async function move(to: SkillDraftTarget): Promise<void> {
  await tx(async (trx) => {
    const draft = expectDefined(await draftStore.getOpenDraftByName(trx, "tide-times"), "draft");
    await draftStore.transitionDraft(trx, draft, to);
  });
}

const openDraft = () =>
  tx(async (trx) => expectDefined(await draftStore.getOpenDraftByName(trx, "tide-times"), "draft"));
const wakeIds = async () => (await db.select().from(owedEventsTable)).map((row) => row.eventId);

describe("requestDraft", () => {
  it("opens a draft in the chat that asked and owes its wake", async () => {
    const { kind, draftId } = expectOk(await ask("k1"));
    expect(kind).toBe("opened");
    expect(await openDraft()).toMatchObject({
      id: draftId,
      ownerUserId,
      channelType: "telegram",
      platformAddress: "1",
    });
    expect(await wakeIds()).toEqual([`skill-draft-wake-${draftId}-insert`]);
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("answers a replayed call with its draft, even one that has ended, and writes nothing", async () => {
    const { draftId } = expectOk(await ask("k1"));
    await move({ state: { status: "abandoned" } });
    // Whatever the chat and the deployment have become since.
    listTurnChats.mockResolvedValue([]);
    expect(expectOk(await ask("k1", skillSpec(), { sandboxConfigured: false }))).toEqual({
      kind: "recovered",
      draftId,
    });
    expect(await wakeIds()).toHaveLength(1);
  });

  it("puts a new spec on the draft that waits, under a new park", async () => {
    const { draftId } = expectOk(await ask("k1"));
    const revised = skillSpec({ description: "Reads the tide table of any port." });
    expect(expectOk(await ask("k2", revised))).toEqual({ kind: "revised", draftId });
    expect(await openDraft()).toMatchObject({ parkSeq: 1, spec: revised, idempotencyKey: "k2" });
    expect(await wakeIds()).toContain(`skill-draft-wake-${draftId}-revise-p1`);
  });

  it("revises a draft whose deploy was denied", async () => {
    expectOk(await ask("k1"));
    await move({
      state: { status: "blocked", taskId: TASK, retry: unfinished, cardPostedAt: null },
      blockedReason: "denied",
    });
    expect(expectOk(await ask("k2")).kind).toBe("revised");
    expect(await openDraft()).toMatchObject({ status: "specifying", blockedReason: null });
  });

  it("refuses a revision while the draft's task may still run", async () => {
    expectOk(await ask("k1"));
    await move({
      state: {
        status: "blocked",
        taskId: TASK,
        retry: { ...unfinished, taskId: TASK },
        cardPostedAt: null,
      },
      blockedReason: "internal",
    });
    expect((await ask("k2"))._unsafeUnwrapErr()).toEqual({ kind: "task_unsettled" });
    expect((await openDraft()).status).toBe("blocked");
  });

  it.each(["specifying", "blocked"] as const)(
    "refuses to revise a draft at %s over another deploy of the name",
    async (status) => {
      expectOk(await ask("k1"));
      if (status === "blocked") {
        await move({
          state: { status, taskId: TASK, retry: unfinished, cardPostedAt: null },
          blockedReason: "register_unavailable",
        });
      }
      await seedDeploy(db, "tide-times", "pending_approval");
      expect((await ask("k2"))._unsafeUnwrapErr()).toEqual({ kind: "pending_deploy" });
      expect(await openDraft()).toMatchObject({ status, idempotencyKey: "k1" });
    },
  );

  it("speaks of the draft while its own deploy waits", async () => {
    expectOk(await ask("k1"));
    const deployId = await seedDeploy(db, "tide-times", "pending_approval");
    await move({
      state: { status: "awaiting_approval", taskId: TASK, deployId, cardPostedAt: null },
    });
    expect((await ask("k2"))._unsafeUnwrapErr()).toEqual({
      kind: "draft_open",
      status: "awaiting_approval",
    });
  });

  it("keeps the draft in the chat of the turn's newest message", async () => {
    listTurnChats.mockResolvedValue([{ ...PRIVATE_CHAT, platformAddress: "2" }, PRIVATE_CHAT]);
    expectOk(await ask("k1"));
    listTurnChats.mockResolvedValue([PRIVATE_CHAT]);
    expect(expectOk(await ask("k2")).kind).toBe("revised");
    expect(await openDraft()).toMatchObject({ platformAddress: "2" });
  });

  it("refuses another user's conversation", async () => {
    getConversation.mockResolvedValue(conversation({ userId: "someone-else" }));
    expect((await ask("k1"))._unsafeUnwrapErr()).toEqual({ kind: "not_owner" });
    expect(await wakeIds()).toEqual([]);
  });

  it.each([
    ["a group", false, [PRIVATE_CHAT]],
    [
      "a turn with a message from a fixed channel",
      true,
      [PRIVATE_CHAT, { ...PRIVATE_CHAT, channelType: "web", identityMode: "fixed" as const }],
    ],
    ["a turn no message of a chat began", true, []],
  ])("refuses %s, a revision included", async (_, isPrivate, chats) => {
    expectOk(await ask("k1"));
    getConversation.mockResolvedValue(conversation({ isPrivate }));
    listTurnChats.mockResolvedValue(chats);
    expect((await ask("k2"))._unsafeUnwrapErr()).toEqual({ kind: "channel_identity_shared" });
    expect(await openDraft()).toMatchObject({ idempotencyKey: "k1" });
  });

  it("refuses a second request while the first is being written", async () => {
    expectOk(await ask("k1"));
    await move({ state: unfinished });
    expect((await ask("k2"))._unsafeUnwrapErr()).toEqual({
      kind: "draft_open",
      status: "authoring",
    });
  });

  it.each([
    ["live", { kind: "skill_exists" }],
    ["rolled_back", { kind: "skill_exists" }],
    ["pending_approval", { kind: "pending_deploy" }],
  ] as const)("refuses a name with a %s deploy", async (status, refusal) => {
    await seedDeploy(db, "tide-times", status);
    expect((await ask("k1"))._unsafeUnwrapErr()).toEqual(refusal);
    expect(await wakeIds()).toEqual([]);
  });

  it("takes a name that was only ever denied", async () => {
    await seedDeploy(db, "tide-times", "denied");
    expect(expectOk(await ask("k1")).kind).toBe("opened");
  });

  it.each([
    ["web_search", undefined, "name_reserved"],
    ["subagent__poet", undefined, "name_reserved"],
    ["tide-times", "every day", "schedule_invalid"],
    ["tide-times", "0 0 31 2 *", "schedule_invalid"],
    ["tide-times", "January 1, 2099 00:00:00 GMT", "schedule_invalid"],
  ] as const)("refuses %s on %s: %s", async (name, schedule, kind) => {
    const spec = skillSpec({ name, ...(schedule !== undefined && { schedule }) });
    expect((await ask("k1", spec))._unsafeUnwrapErr().kind).toBe(kind);
  });

  it("refuses a spec whose permissions no card could show whole", async () => {
    const allow = Array.from({ length: 40 }, (_, i) => `${"h".repeat(60)}${i}.example.com`);
    const refusal = (await ask("k1", skillSpec({ network: { allow } })))._unsafeUnwrapErr();
    expect(refusal).toMatchObject({ kind: "permissions_too_long", max: 2_500 });
    expect(await wakeIds()).toEqual([]);
  });

  it("refuses where no task could run", async () => {
    expect((await ask("k1", skillSpec(), { sandboxConfigured: false }))._unsafeUnwrapErr()).toEqual(
      {
        kind: "sandbox_unconfigured",
      },
    );
    getRepoByName.mockResolvedValue(undefined);
    expect((await ask("k1"))._unsafeUnwrapErr()).toEqual({ kind: "skills_repo_unconfigured" });
    expect(relay.wake).not.toHaveBeenCalled();
  });
});
