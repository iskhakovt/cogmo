/**
 * A scheduled skill's result to its user's chat (design/skills-runs.md → Scheduled
 * results), over the real stores, with the channels faked: a chat "has" what
 * its `perform` was given.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import { DrizzleSkillRunMessageStore } from "../skills/store/run-messages.js";
import { seedConversation, TEST_MODEL } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { seedReturnedRun } from "../test/skill-run-fixtures.js";
import { someoneThere } from "../test/someone-there.js";
import type { ChannelActionResult } from "./channel-actions.js";
import {
  type DeliverSkillResultDeps,
  deliverSkillResult,
  settleSkillResult,
} from "./deliver-skill-result.js";
import { DrizzleTransportStore } from "./store/index.js";
import type { ChannelAction } from "./types.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();
const runMessages = new DrizzleSkillRunMessageStore();
const IDLE_MINUTES = 60;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterAll(async () => {
  await close();
});
beforeEach(async () => {
  await truncateAll(db);
});

type Post = Extract<ChannelAction, { kind: "post_skill_result" }>;

async function setup() {
  const { userId, profileId, conversationId } = await seedConversation(tx);
  const posts: Post[] = [];
  const openTabs = new Set<string>();
  const channels = new Map<string, string>();
  let answer: ChannelActionResult<"post_skill_result"> = {
    kind: "performed",
    action: "post_skill_result",
    outcome: "posted",
  };

  async function channelId(type: string): Promise<string> {
    const known = channels.get(type);
    if (known !== undefined) return known;
    const { id } = await tx((trx) =>
      transportStore.createChannel(trx, { type, credentials: {}, identityMode: "fixed" }),
    );
    channels.set(type, id);
    return id;
  }

  const perform = vi.fn(async (_channel: string, action: ChannelAction) => {
    if (action.kind !== "post_skill_result") throw new Error(`unexpected ${action.kind}`);
    posts.push(action);
    return answer;
  });

  const deps: DeliverSkillResultDeps = {
    runInTx: tx,
    agentStore,
    transportStore,
    runMessages,
    skillRunner: {
      loadRunResult: vi.fn(async () => ({
        skillName: "rates",
        userId,
        profileId,
        text: "EUR 1.09",
      })),
    },
    // The generic port, over one kind of action.
    channelActions: { perform: perform as never },
    isSomeoneThere: someoneThere((address) => openTabs.has(address)),
    idleTimeoutMs: IDLE_MINUTES * 60_000,
    clock: () => new Date(),
  };

  return {
    userId,
    profileId,
    conversationId,
    deps,
    posts,
    perform,
    openTabs,
    answerWith: (next: ChannelActionResult<"post_skill_result">) => {
      answer = next;
    },
    run: async () => (await seedReturnedRun(tx, { userId, profileId, output: "EUR 1.09" })).runId,
    row: async (runId: string) =>
      expectDefined(await tx((trx) => runMessages.findByRun(trx, runId)), "the run's message"),
    async show(type: string, address: string, conversation: string) {
      const channel = await channelId(type);
      await tx((trx) =>
        transportStore.swapSession(trx, channel, address, {
          conversationId: conversation,
          receive: type === "web" ? "all" : "routed",
        }),
      );
    },
    async shownAt(type: string, address: string) {
      const channel = await channelId(type);
      return (await tx((trx) => transportStore.resolveSession(trx, channel, address)))
        ?.conversationId;
    },
    async say(conversation: string, minutesAgo: number) {
      const { id } = await tx((trx) =>
        agentStore.insertMessage(trx, {
          conversationId: conversation,
          role: "user",
          content: "hi",
          profileId,
          model: TEST_MODEL,
          firstInboundMessageId: null,
          lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
        }),
      );
      await db.execute(
        sql`UPDATE messages SET created_at = now() - make_interval(mins => ${minutesAgo}) WHERE id = ${id}`,
      );
      await db.execute(
        sql`UPDATE channel_sessions SET created_at = now() - make_interval(mins => ${minutesAgo + 1})`,
      );
    },
    async conversationOnAnotherProfile() {
      const other = await tx((trx) =>
        agentStore
          .createProfile(trx, {
            userId: null,
            name: "private",
            basePrompt: "",
            model: TEST_MODEL,
            toolSet: [],
          })
          .then(expectOk),
      );
      const { id } = await tx((trx) =>
        agentStore.createConversation(trx, { userId, profileId: other.id, isPrivate: true }),
      );
      return id;
    },
  };
}

describe("deliverSkillResult", () => {
  it("sends the result to the chat the user is talking on, and keeps it with the conversation", async () => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    await user.say(user.conversationId, 5);
    const runId = await user.run();

    expect(await deliverSkillResult(user.deps, { runId })).toEqual({
      status: "sent",
      reason: null,
    });

    const row = await user.row(runId);
    expect(row).toMatchObject({ conversationId: user.conversationId, text: "EUR 1.09" });
    expect(user.posts).toEqual([
      {
        kind: "post_skill_result",
        platformAddress: "42",
        messageId: row.id,
        conversationId: user.conversationId,
        text: "⏰ rates\n\nEUR 1.09",
      },
    ]);
  });

  it("opens a fresh conversation for a chat that went idle, as a reminder does", async () => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    await user.say(user.conversationId, IDLE_MINUTES + 5);
    const runId = await user.run();

    await deliverSkillResult(user.deps, { runId });

    const { conversationId } = await user.row(runId);
    expect(conversationId).not.toBe(user.conversationId);
    expect(await user.shownAt("telegram", "42")).toBe(conversationId);
    expect(user.posts).toHaveLength(1);
  });

  it("sends once when the activity runs again after its result was lost", async () => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    const runId = await user.run();

    const first = await deliverSkillResult(user.deps, { runId });
    const again = await deliverSkillResult(user.deps, { runId });

    expect(again).toEqual(first);
    expect(user.posts).toHaveLength(1);
  });

  it("doesn't send again what an attempt died sending, and says its outcome is lost", async () => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    await user.say(user.conversationId, IDLE_MINUTES + 5);
    const runId = await user.run();
    user.perform.mockImplementationOnce(async () => {
      throw new Error("the process died");
    });
    await expect(deliverSkillResult(user.deps, { runId })).rejects.toThrow("the process died");
    const placedIn = (await user.row(runId)).conversationId;

    expect(await deliverSkillResult(user.deps, { runId })).toEqual({
      status: "failed",
      reason: "outcome_lost",
    });

    expect(user.perform).toHaveBeenCalledTimes(1);
    // One rotation: the retry opened no second conversation.
    expect(await user.shownAt("telegram", "42")).toBe(placedIn);
  });

  it("sends nothing to a chat that is on another profile, and records why", async () => {
    const user = await setup();
    const other = await user.conversationOnAnotherProfile();
    await user.show("telegram", "42", other);
    const runId = await user.run();

    expect(await deliverSkillResult(user.deps, { runId })).toEqual({
      status: "skipped",
      reason: "no_reachable_channel",
    });

    expect(user.posts).toEqual([]);
    expect(await user.shownAt("telegram", "42")).toBe(other);
    expect(await user.row(runId)).toMatchObject({ conversationId: null, text: null });
  });

  it("counts a result as sent when every Web UI tab is closed, since history shows it", async () => {
    const user = await setup();
    await user.show("web", "tab-1", user.conversationId);
    user.answerWith({ kind: "unsupported" });
    const runId = await user.run();

    expect(await deliverSkillResult(user.deps, { runId })).toEqual({
      status: "sent",
      reason: null,
    });
    expect((await user.row(runId)).conversationId).toBe(user.conversationId);
  });

  it("moves an idle open tab to the fresh conversation the message names", async () => {
    const user = await setup();
    await user.show("web", "tab-1", user.conversationId);
    await user.say(user.conversationId, IDLE_MINUTES + 5);
    user.openTabs.add("tab-1");
    const runId = await user.run();

    await deliverSkillResult(user.deps, { runId });

    const { conversationId } = await user.row(runId);
    expect(conversationId).not.toBe(user.conversationId);
    expect(await user.shownAt("web", "tab-1")).toBe(conversationId);
    expect(user.posts).toMatchObject([{ platformAddress: "tab-1", conversationId }]);
  });

  it("decides again when the tab it counted on closes before the message is placed", async () => {
    const user = await setup();
    const newest = await tx((trx) =>
      agentStore.createConversation(trx, {
        userId: user.userId,
        profileId: user.profileId,
        isPrivate: true,
      }),
    );
    await user.show("web", "tab-1", user.conversationId);
    await user.say(user.conversationId, 1);
    const runId = await user.run();
    user.openTabs.add("tab-1");
    // The clock is read once the chats are, and before the rows are held.
    const clock = () => {
      user.openTabs.delete("tab-1");
      return new Date();
    };

    await deliverSkillResult({ ...user.deps, clock }, { runId });

    expect((await user.row(runId)).conversationId).toBe(newest.id);
  });

  it("counts a result one of two chats took as sent", async () => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    await user.show("telegram", "43", user.conversationId);
    user.perform.mockResolvedValueOnce({
      kind: "performed",
      action: "post_skill_result",
      outcome: "post_failed",
    });
    const runId = await user.run();

    expect(await deliverSkillResult(user.deps, { runId })).toEqual({
      status: "sent",
      reason: null,
    });
    expect(user.perform).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      { kind: "performed", action: "post_skill_result", outcome: "post_failed" } as const,
      "post_failed",
    ],
    [{ kind: "no_channel" } as const, "no_open_chat"],
  ])("records a send that answers %j as failed", async (result, reason) => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    user.answerWith(result);
    const runId = await user.run();

    expect(await deliverSkillResult(user.deps, { runId })).toEqual({ status: "failed", reason });
    expect(await deliverSkillResult(user.deps, { runId })).toEqual({ status: "failed", reason });
    expect(user.perform).toHaveBeenCalledTimes(1);
  });
});

describe("settleSkillResult", () => {
  it("records a result that was never placed, and nothing over one that was sent", async () => {
    const user = await setup();
    await user.show("telegram", "42", user.conversationId);
    const [never, sent] = [await user.run(), await user.run()];
    await deliverSkillResult(user.deps, { runId: sent });

    expect(await settleSkillResult(user.deps, { runId: never })).toEqual({
      status: "skipped",
      reason: "not_placed",
    });
    expect(await settleSkillResult(user.deps, { runId: sent })).toEqual({
      status: "sent",
      reason: null,
    });
    // A late attempt finds the record and sends nothing.
    await deliverSkillResult(user.deps, { runId: never });
    expect(user.posts).toHaveLength(1);
  });
});
