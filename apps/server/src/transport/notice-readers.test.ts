/**
 * Which profile's turn is told of a notice, a scheduled skill's result or a
 * coding task's failure, over the real
 * stores, the profile switch and the turn's own preparation
 * (design/memory.md → Beyond memory).
 */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { announceTaskFailure } from "../agent/coding/announce-task-failure.js";
import { createCodingService } from "../agent/coding/service.js";
import { DrizzleCodingStore } from "../agent/coding/store/index.js";
import { loadTurnNotices } from "../agent/conversation/load-turn-notices.js";
import { prepareTurn } from "../agent/handle-message/prepare-turn.js";
import { speakerOrigin } from "../agent/memory-tags.js";
import { DrizzleAgentStore, type NoticeOutcome } from "../agent/store/index.js";
import { notices, profiles } from "../agent/store/schema.js";
import {
  CODING_FAILURES_HEADER,
  NOTICES_SHOWN,
  SKILL_RESULTS_HEADER,
} from "../agent/turn-context.js";
import type { Database, Transactor } from "../db/index.js";
import { SKILLS_CODING_REPO_NAME } from "../skills/repo.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedUser, TEST_MODEL } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { codingRepoRow, writeAsPlanRun } from "../test/coding-fixtures.js";
import { mockTransportStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { seedSkillResult } from "../test/skill-run-fixtures.js";
import {
  admitScheduledTurn,
  completeWithReply,
  moveToClass,
  turnPreparation,
} from "../test/turn-preparation.js";
import type { ChannelActions } from "./channel-actions.js";
import { createCodingFailureNoticeActivities } from "./coding-failure-notice.js";
import { createConversations } from "./namespaces/conversations.js";
import type { ActiveSession } from "./store/index.js";

const RESULT = "the rate is 1.09";
const SENT: NoticeOutcome = { status: "sent" };

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const codingStore = new DrizzleCodingStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

async function seedRepo(name: string): Promise<void> {
  const found = await tx((trx) => codingStore.getRepoByName(trx, name));
  if (found !== undefined) return;
  await tx((trx) => {
    const { id: _id, createdAt: _at, ...repo } = codingRepoRow({ name, maxConcurrentTasks: 5 });
    return codingStore.insertRepo(trx, repo).then(expectOk);
  });
}

/** A conversation on a profile of the restricted class `sealed`, and another profile, of no class. */
async function setup() {
  const prep = await turnPreparation(tx);
  await moveToClass(tx, prep, "sealed");
  const { userId } = expectDefined(
    await tx((trx) => store.getConversation(trx, prep.conversationId)),
    "conversation",
  );
  await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", true));
  const own = prep.stamp.profileId;
  const profile = (name: string, owner: string) =>
    tx(async (trx) => {
      const created = await store.createProfile(trx, {
        userId: owner,
        name,
        basePrompt: "You are a test assistant.",
        model: TEST_MODEL,
        toolSet: [],
      });
      return expectOk(created).id;
    });
  const other = await profile("other", userId);
  const conversations = createConversations({
    channelId: "channel",
    runInTx: tx,
    transportStore: mockTransportStore({ resolveUser: async () => ({ userId }) }),
    agentStore: store,
    owedEvents: mock<Pick<OwedEventStore, "record">>(),
    relay: mock<Pick<OwedEventRelay, "wake">>(),
    defaultProfileId: own,
    mcpRegistry: undefined,
    compactConversation: undefined,
  });
  let current = own;
  return {
    userId,
    conversationId: prep.conversationId,
    own,
    other,
    profile,
    place: (text: string, profileId: string, outcome: NoticeOutcome | null = SENT) =>
      seedSkillResult(tx, {
        profileId,
        conversationId: prep.conversationId,
        text,
        outcome,
      }),
    /** A task the profile delegates, which fails: for the agent alone, or `posted` to the chats. */
    async failTask(profileId: string, detail: string, posted = false) {
      const repoName = posted ? SKILLS_CODING_REPO_NAME : "cogmo";
      await seedRepo(repoName);
      const profile = await tx((trx) => store.getProfile(trx, profileId));
      const coding = createCodingService(
        {
          runInTx: tx,
          codingStore,
          owedEvents: new DrizzleOwedEventStore(),
          relay: { wake: async () => undefined },
          sandboxAvailable: true,
        },
        {
          conversationId: prep.conversationId,
          profileId,
          spokenOrigin: async () => speakerOrigin(profile, userId),
        },
      );
      const { taskId } = await coding.delegate({ goal: "the goal", repoName });
      if (taskId === null) throw new Error("the task was refused");
      await writeAsPlanRun(tx, codingStore, taskId, {
        worktreeAssignment: { type: "host-path", branch: "cogmo/b", worktreePath: "/w" },
      });
      return async () => {
        const reason = "install_failed";
        await tx((trx) => codingStore.failTaskIfNonTerminal(trx, taskId, { reason, detail }));
        const publisher = mock<EventPublisher>();
        const announced = await announceTaskFailure(
          { runInTx: tx, store: codingStore, agentStore: store, publisher },
          { taskId, reason },
        );
        if (!posted) return announced;
        const channelActions = mock<ChannelActions>();
        channelActions.perform.mockResolvedValue({
          kind: "performed",
          action: "post_coding_failure",
          outcome: "posted",
        });
        await createCodingFailureNoticeActivities({
          runInTx: tx,
          agentStore: store,
          codingStore,
          transportStore: mockTransportStore({
            getActiveSessionsForConversation: async () => [
              mock<ActiveSession>({ channelId: "tg", platformAddress: "42" }),
            ],
          }),
          channelActions,
        }).postCodingFailureNotice({ conversationId: prep.conversationId, taskId, reason });
        return announced;
      };
    },
    async switchTo(profileId: string) {
      expectOk(await conversations.setProfile("handle", prep.conversationId, profileId));
      current = profileId;
    },
    /** The context the conversation's next turn leads with; the turn is answered. */
    async nextTurn(): Promise<string> {
      const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question");
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
      const context = await tx((trx) =>
        store.getTurnContext(trx, expectDefined(turn.userMessageId, "user row")),
      );
      const stamp = { ...prep.stamp, profileId: current };
      await completeWithReply(tx, { ...prep, stamp }, turnId, "the reply");
      return expectDefined(context, "turn context").rendered;
    },
  };
}

describe("a scheduled skill's result", () => {
  it("waits for a profile cleared for its class, which is told once", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);

    await switchTo(other);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);

    await switchTo(own);
    expect(await nextTurn()).toContain(RESULT);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);
  });

  it("is told to another profile whose scope lists its class", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);
    await db
      .update(profiles)
      .set({
        memoryScope: {
          compartments: ["work"],
          trust: ["first-party"],
          profileClasses: ["sealed"],
        },
      })
      .where(eq(profiles.id, other));

    await switchTo(other);

    expect(await nextTurn()).toContain(RESULT);
  });

  it("is neither counted nor marked told beside those a profile is told", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);
    for (let i = 0; i <= NOTICES_SHOWN; i++) await place(`open ${i};`, other);

    await switchTo(other);
    const told = await nextTurn();
    expect(told).toContain("1 earlier ones aren't shown here.");
    expect(told).not.toContain(RESULT);

    await switchTo(own);
    const later = await nextTurn();
    expect(later).toContain(RESULT);
    expect(later).not.toContain("open 0;");
  });

  it("counts as of a restricted class when its class can't be told", async () => {
    const { own, other, profile, place, switchTo, nextTurn } = await setup();
    // Another user's classes say nothing about this user's.
    await place(RESULT, await profile("elsewhere", await seedUser(tx)));

    await switchTo(other);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);

    await switchTo(own);
    expect(await nextTurn()).toContain(RESULT);
  });

  it("keeps the class it was written under when its profile leaves it", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);
    await db.update(profiles).set({ profileClass: null }).where(eq(profiles.id, own));

    await switchTo(other);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);

    await place("the later rate", own);
    const told = await nextTurn();
    expect(told).toContain("the later rate");
    expect(told).not.toContain(RESULT);
  });

  it("is judged by the rules in force when it is read", async () => {
    const { userId, conversationId, own, other, place } = await setup();
    await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", false));
    const id = await place(RESULT, own, null);
    // The class closes, and then the send ends, as soon as the read's first transaction has.
    const closing: Transactor = async (cb) => {
      const read = await tx(cb);
      await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", true));
      await db.update(notices).set(SENT).where(eq(notices.id, id));
      return read;
    };

    const { skillResults } = await loadTurnNotices(
      { runInTx: closing, agentStore: store },
      {
        conversationId,
        userId,
        turnRowId: id,
        profileId: other,
        profile: await tx((trx) => store.getProfile(trx, other)),
      },
    );

    expect(skillResults).toEqual({ latest: [], older: [] });
  });

  it("of a private profile is told to that profile alone", async () => {
    const { own, other, place, nextTurn } = await setup();
    await place(RESULT, other);
    await place("the other rate", own);
    await db.update(profiles).set({ private: true }).where(eq(profiles.id, other));

    const told = await nextTurn();

    expect(told).toContain("the other rate");
    expect(told).not.toContain(RESULT);
  });

  it("of a private profile is told to that profile", async () => {
    const { own, place, nextTurn } = await setup();
    await place(RESULT, own);
    await db.update(profiles).set({ private: true }).where(eq(profiles.id, own));

    expect(await nextTurn()).toContain(RESULT);
  });
});

describe("a coding task's failure", () => {
  const DETAIL = "lockfile out of date";

  it.each([
    ["for the agent alone", false, ", not sent to the user"],
    ["a chat was sent", true, ", sent to the user:"],
  ])("%s is told once to the profile that delegated it", async (_case, posted, delivery) => {
    const { own, failTask, nextTurn } = await setup();
    const fail = await failTask(own, DETAIL, posted);
    expect(await nextTurn()).not.toContain(CODING_FAILURES_HEADER);

    const announced = await fail();

    const told = await nextTurn();
    expect(told).toContain(DETAIL);
    expect(told).toContain(delivery);

    // Its activities run again, their results lost.
    expect(await fail()).toEqual(announced);
    expect(await nextTurn()).not.toContain(CODING_FAILURES_HEADER);
  });

  it("waits for a profile cleared for its class when the conversation switched meanwhile", async () => {
    const { own, other, failTask, switchTo, nextTurn } = await setup();
    const fail = await failTask(own, DETAIL);
    await switchTo(other);
    await fail();

    const untold = await nextTurn();
    expect(untold).not.toContain(CODING_FAILURES_HEADER);
    expect(untold).not.toContain(DETAIL);

    await switchTo(own);
    expect(await nextTurn()).toContain(DETAIL);
  });

  it("is told to another profile when its class restricts nothing", async () => {
    const { own, other, failTask, switchTo, nextTurn } = await setup();
    await (await failTask(other, DETAIL))();

    await switchTo(own);

    expect(await nextTurn()).toContain(DETAIL);
  });

  it("keeps the class its task was delegated under when the profile leaves it before the failure", async () => {
    const { own, other, failTask, switchTo, nextTurn } = await setup();
    const fail = await failTask(own, DETAIL);
    await db.update(profiles).set({ profileClass: null }).where(eq(profiles.id, own));
    await fail();

    await switchTo(other);
    expect(await nextTurn()).not.toContain(CODING_FAILURES_HEADER);

    await db.update(profiles).set({ profileClass: "sealed" }).where(eq(profiles.id, own));
    await switchTo(own);
    expect(await nextTurn()).toContain(DETAIL);
  });

  it("is neither counted nor marked told beside those a profile is told", async () => {
    const { own, other, failTask, switchTo, nextTurn } = await setup();
    await (await failTask(own, DETAIL))();
    await (await failTask(other, "the open detail"))();

    await switchTo(other);
    const told = await nextTurn();
    expect(told).toContain("the open detail");
    expect(told).not.toContain(DETAIL);
    expect(told).not.toContain("earlier ones");

    await switchTo(own);
    expect(await nextTurn()).toContain(DETAIL);
  });

  it("of a private profile is told to that profile", async () => {
    const { own, failTask, nextTurn } = await setup();
    await db.update(profiles).set({ private: true }).where(eq(profiles.id, own));
    await (await failTask(own, DETAIL))();

    expect(await nextTurn()).toContain(DETAIL);
  });

  it("of a private profile is told to that profile alone", async () => {
    const { own, other, failTask, switchTo, nextTurn } = await setup();
    await (await failTask(other, DETAIL))();
    await db.update(profiles).set({ private: true }).where(eq(profiles.id, other));

    expect(await nextTurn()).not.toContain(CODING_FAILURES_HEADER);

    await db.update(profiles).set({ private: false }).where(eq(profiles.id, other));
    await switchTo(own);
    expect(await nextTurn()).toContain(DETAIL);
  });
});
