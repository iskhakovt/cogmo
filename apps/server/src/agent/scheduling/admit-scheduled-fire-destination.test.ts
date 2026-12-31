/**
 * Where a fire lands among the chats a user has (design/scheduling.md →
 * Synthetic conversation turn), over the real stores: the conversation each
 * chat is on is the transport's, its last message the agent's.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { seedConversation, seedUser, TEST_MODEL } from "../../test/agent-store-fixtures.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { someoneThere } from "../../test/someone-there.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { DrizzleAgentStore } from "../store/index.js";
import { admitScheduledFire } from "./admit-scheduled-fire.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();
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

async function openUser() {
  const { userId, profileId, conversationId: first } = await seedConversation(tx);
  const channels = new Map<string, string>();
  const openTabs = new Set<string>();

  async function channelId(type: string): Promise<string> {
    const known = channels.get(type);
    if (known !== undefined) return known;
    const { id } = await tx((trx) =>
      transportStore.createChannel(trx, { type, credentials: {}, identityMode: "fixed" }),
    );
    channels.set(type, id);
    return id;
  }

  return {
    userId,
    first,
    /** `show` opens a tab; this ends its stream and leaves its session. */
    closeTab: (address: string) => openTabs.delete(address),
    /** Its stream connects again. */
    reopenTab: (address: string) => openTabs.add(address),
    openConversation: async (isPrivate: boolean, owner: string) =>
      (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId: owner, profileId, isPrivate }),
        )
      ).id,
    async openConversationOnAnotherProfile() {
      const { id: other } = await tx((trx) =>
        agentStore
          .createProfile(trx, {
            userId: null,
            name: "another",
            basePrompt: "You are another assistant.",
            model: TEST_MODEL,
            toolSet: [],
          })
          .then(expectOk),
      );
      return (
        await tx((trx) =>
          agentStore.createConversation(trx, { userId, profileId: other, isPrivate: true }),
        )
      ).id;
    },
    /** Opens the conversation `minutesAgo`. */
    async setAge(conversationId: string, minutesAgo: number) {
      await db.execute(
        sql`UPDATE conversations SET created_at = now() - make_interval(mins => ${minutesAgo}) WHERE id = ${conversationId}`,
      );
    },
    /** A message on the conversation, `minutesAgo`. */
    async say(conversationId: string, minutesAgo: number) {
      const { id } = await tx((trx) =>
        agentStore.insertMessage(trx, {
          conversationId,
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
    },
    /** The chat at `address` takes up the conversation, `minutesAgo`. */
    async show(type: string, address: string, conversationId: string, minutesAgo: number) {
      const channel = await channelId(type);
      if (type === "web") openTabs.add(address);
      const { session } = await tx((trx) =>
        transportStore.swapSession(trx, channel, address, {
          conversationId,
          receive: type === "web" ? "all" : "routed",
        }),
      );
      await db.execute(
        sql`UPDATE channel_sessions SET created_at = now() - make_interval(mins => ${minutesAgo}) WHERE id = ${session.id}`,
      );
      return session.id;
    },
    async shownAt(type: string, address: string) {
      const channel = await channelId(type);
      return (await tx((trx) => transportStore.resolveSession(trx, channel, address)))
        ?.conversationId;
    },
    /**
     * A reminder comes due now: the conversation its fire landed on.
     * `afterReads` runs each time the fire has read where the user is.
     */
    async fire(afterReads?: () => void): Promise<string> {
      const scheduledFor = new Date("2026-05-14T09:00:00.000Z");
      const taskId = await tx(async (trx) => {
        const task = await agentStore.createScheduledTask(trx, {
          userId,
          profileId,
          kind: "recurring",
          cron: "0 9 * * *",
          timezone: "UTC",
          prompt: "briefing",
          nextRunAt: new Date("2026-05-15T09:00:00.000Z"),
          enabled: true,
          lateness: { kind: "none" },
          origin: { kind: "unclassed" },
          source: "wizard",
        });
        await agentStore.insertOrRecoverFire(trx, {
          scheduleId: task.scheduleId,
          scheduledFor,
          missedSlots: 0,
          expiresAt: null,
          initial: { status: "owed" },
        });
        return task.id;
      });
      const verdict = await admitScheduledFire(
        {
          runInTx: tx,
          agentStore,
          transportStore,
          owedEvents: new DrizzleOwedEventStore(),
          isSomeoneThere: someoneThere((address) => openTabs.has(address)),
          idleTimeoutMs: IDLE_MINUTES * 60_000,
          clock: () => {
            afterReads?.();
            return new Date();
          },
        },
        { taskId, scheduledFor: scheduledFor.toISOString() },
      );
      assertKind(verdict, "dispatched");
      return verdict.conversationId;
    },
  };
}

describe("a fire, for a user with one chat", () => {
  it("lands on the older conversation the chat resumed and is talking on", async () => {
    const user = await openUser();
    const newer = await user.openConversation(true, user.userId);
    await user.say(newer, 600);
    await user.say(user.first, 1);
    await user.show("telegram", "42", user.first, 30);

    expect(await user.fire()).toBe(user.first);
    expect(await user.shownAt("telegram", "42")).toBe(user.first);
  });

  it("does not land on a newer conversation the chat has left", async () => {
    const user = await openUser();
    const newer = await user.openConversation(true, user.userId);
    await user.say(user.first, 10);
    await user.say(newer, 5);
    // A tab still shows the newer one; the chat went back to the older.
    await user.show("web", "tab-1", newer, 20);
    await user.show("telegram", "42", user.first, 4);

    expect(await user.fire()).toBe(user.first);
  });

  it("leaves a chat on the old conversation it resumed a moment ago, before its first message", async () => {
    const user = await openUser();
    await user.say(user.first, 6000);
    await user.show("telegram", "42", user.first, 1);

    expect(await user.fire()).toBe(user.first);
  });

  it("moves an idle chat onto a fresh conversation", async () => {
    const user = await openUser();
    await user.say(user.first, IDLE_MINUTES + 1);
    await user.show("telegram", "42", user.first, 6000);

    const landed = await user.fire();
    expect(landed).not.toBe(user.first);
    expect(await user.shownAt("telegram", "42")).toBe(landed);
  });

  it("leaves a chat another user has taken over, and lands on the tab", async () => {
    const user = await openUser();
    const theirs = await user.openConversation(true, await seedUser(tx));
    await user.say(user.first, 300);
    await user.show("telegram", "42", user.first, 600);
    await user.show("telegram", "42", theirs, 1);
    await user.show("web", "tab-1", user.first, 5);

    expect(await user.fire()).toBe(user.first);
    expect(await user.shownAt("telegram", "42")).toBe(theirs);
  });

  it("lands on the tab the user is talking in when nothing else reaches them", async () => {
    const user = await openUser();
    await user.say(user.first, 1);
    await user.show("web", "tab-1", user.first, 5);

    expect(await user.fire()).toBe(user.first);
  });

  it("lands on the open tab, not on a closed one an earlier fire was active at later", async () => {
    const user = await openUser();
    const earlierFire = await user.openConversation(true, user.userId);
    await user.say(user.first, 5);
    await user.show("web", "tab-2", user.first, 10);
    await user.say(earlierFire, 1);
    await user.show("web", "tab-1", earlierFire, 20);
    user.closeTab("tab-1");

    expect(await user.fire()).toBe(user.first);
  });

  it("lands on the newest conversation when the only open tab closes before the fire is written", async () => {
    const user = await openUser();
    const newest = await user.openConversation(true, user.userId);
    await user.say(user.first, 1);
    await user.show("web", "tab-1", user.first, 5);

    expect(await user.fire(() => user.closeTab("tab-1"))).toBe(newest);
  });

  it("lands on the engaged newest conversation when an idle tab closes before the fire is written", async () => {
    const user = await openUser();
    const newest = await user.openConversation(true, user.userId);
    await user.say(newest, 1);
    await user.say(user.first, 120);
    await user.show("web", "tab-1", user.first, 120);

    expect(await user.fire(() => user.closeTab("tab-1"))).toBe(newest);
    expect(await user.shownAt("web", "tab-1")).toBe(user.first);
  });

  it("lands on the tab that opened as the only other one closed, mid-read", async () => {
    const user = await openUser();
    const shownLater = await user.openConversation(true, user.userId);
    await user.openConversation(true, user.userId);
    await user.say(user.first, 1);
    await user.show("web", "tab-1", user.first, 5);
    await user.say(shownLater, 2);
    await user.show("web", "tab-2", shownLater, 5);
    user.closeTab("tab-2");
    const { findNewestPrivateConversation } = agentStore;
    const read = vi
      .spyOn(agentStore, "findNewestPrivateConversation")
      .mockImplementationOnce(async (...args) => {
        user.closeTab("tab-1");
        user.reopenTab("tab-2");
        return findNewestPrivateConversation(...args);
      });

    expect(await user.fire()).toBe(shownLater);
    read.mockRestore();
  });

  it("moves an idle open tab and leaves a closed one", async () => {
    const user = await openUser();
    await user.say(user.first, 300);
    await user.show("web", "tab-1", user.first, 600);
    await user.show("web", "tab-2", user.first, 600);
    user.closeTab("tab-1");

    const landed = await user.fire();
    expect(landed).not.toBe(user.first);
    expect(await user.shownAt("web", "tab-2")).toBe(landed);
    expect(await user.shownAt("web", "tab-1")).toBe(user.first);
  });

  it("lands on the newest conversation when every tab is closed", async () => {
    const user = await openUser();
    const newest = await user.openConversation(true, user.userId);
    await user.say(newest, 10);
    await user.say(user.first, 1);
    await user.show("web", "tab-1", user.first, 20);
    user.closeTab("tab-1");

    expect(await user.fire()).toBe(newest);
  });

  it("opens a fresh conversation, moving no tab, when every tab is closed and the newest is idle", async () => {
    const user = await openUser();
    const newest = await user.openConversation(true, user.userId);
    await user.setAge(newest, 600);
    await user.say(newest, 300);
    await user.say(user.first, 1);
    await user.show("web", "tab-1", user.first, 20);
    user.closeTab("tab-1");

    const landed = await user.fire();
    expect([user.first, newest]).not.toContain(landed);
    expect(await user.shownAt("web", "tab-1")).toBe(user.first);
  });

  it("opens a fresh conversation when the newest runs another profile", async () => {
    const user = await openUser();
    await user.say(user.first, 1);
    await user.show("web", "tab-1", user.first, 20);
    user.closeTab("tab-1");
    const other = await user.openConversationOnAnotherProfile();
    await user.say(other, 1);

    const landed = await user.fire();
    expect([user.first, other]).not.toContain(landed);
  });

  it("stays out of a group: it lands on the tab and the group keeps its conversation", async () => {
    const user = await openUser();
    const group = await user.openConversation(false, user.userId);
    await user.say(group, 1);
    await user.show("telegram", "-100", group, 30);
    await user.say(user.first, 5);
    await user.show("web", "tab-1", user.first, 10);

    expect(await user.fire()).toBe(user.first);
    expect(await user.shownAt("telegram", "-100")).toBe(group);
  });

  it("leaves a group where it is when it moves an idle chat", async () => {
    const user = await openUser();
    const group = await user.openConversation(false, user.userId);
    await user.say(group, 1);
    await user.show("telegram", "-100", group, 30);
    await user.say(user.first, 300);
    await user.show("telegram", "42", user.first, 600);

    const landed = await user.fire();
    expect(await user.shownAt("telegram", "42")).toBe(landed);
    expect(await user.shownAt("telegram", "-100")).toBe(group);
  });

  it("stays on an active Direct chat outside any client when there is nothing else", async () => {
    const user = await openUser();
    await user.say(user.first, 5);
    await user.show("direct", "local", user.first, 600);

    expect(await user.fire()).toBe(user.first);
  });
});

describe("a fire, for a user with two chats on one conversation", () => {
  it("counts the later session's opening", async () => {
    const user = await openUser();
    await user.say(user.first, 6000);
    await user.show("telegram", "42", user.first, 1);
    await user.show("telegram", "43", user.first, 5000);

    expect(await user.fire()).toBe(user.first);
  });
});

describe("a fire, for a user with two chats on different conversations", () => {
  it("lands where the user is talking and moves neither chat", async () => {
    const user = await openUser();
    const other = await user.openConversation(true, user.userId);
    await user.say(user.first, 1);
    await user.show("telegram", "42", user.first, 600);
    await user.say(other, 300);
    await user.show("telegram", "43", other, 600);

    expect(await user.fire()).toBe(user.first);
    expect(await user.shownAt("telegram", "42")).toBe(user.first);
    expect(await user.shownAt("telegram", "43")).toBe(other);
  });

  it("lands on the later of two the user is talking on, and moves neither chat", async () => {
    const user = await openUser();
    const other = await user.openConversation(true, user.userId);
    await user.say(other, 10);
    await user.show("telegram", "43", other, 600);
    await user.say(user.first, 2);
    await user.show("telegram", "42", user.first, 600);

    expect(await user.fire()).toBe(user.first);
    expect(await user.shownAt("telegram", "43")).toBe(other);
  });

  it("moves both onto one fresh conversation when both are idle", async () => {
    const user = await openUser();
    const other = await user.openConversation(true, user.userId);
    await user.say(user.first, 300);
    await user.show("telegram", "42", user.first, 600);
    await user.say(other, 400);
    await user.show("telegram", "43", other, 600);

    const landed = await user.fire();
    expect([user.first, other]).not.toContain(landed);
    expect(await user.shownAt("telegram", "42")).toBe(landed);
    expect(await user.shownAt("telegram", "43")).toBe(landed);
  });

  it("moves both when the user's only recent chat was ended", async () => {
    const user = await openUser();
    const other = await user.openConversation(true, user.userId);
    await user.say(user.first, 300);
    await user.show("telegram", "42", user.first, 600);
    await user.say(other, 1);
    const ended = await user.show("telegram", "43", other, 600);
    await tx((trx) => transportStore.closeSession(trx, ended));

    const landed = await user.fire();
    expect([user.first, other]).not.toContain(landed);
    expect(await user.shownAt("telegram", "43")).toBe(landed);
  });

  it("does not land at a Direct address nobody reads", async () => {
    const user = await openUser();
    const other = await user.openConversation(true, user.userId);
    await user.say(user.first, 5);
    await user.show("telegram", "42", user.first, 600);
    await user.say(other, 1);
    await user.show("direct", "local", other, 600);

    expect(await user.fire()).toBe(user.first);
  });

  it("lands on the chat, not on the web tab the user talked in last", async () => {
    const user = await openUser();
    const other = await user.openConversation(true, user.userId);
    await user.say(user.first, 300);
    await user.show("telegram", "42", user.first, 600);
    await user.say(other, 1);
    await user.show("web", "tab-1", other, 5);

    const landed = await user.fire();
    expect(await user.shownAt("telegram", "42")).toBe(landed);
    expect(await user.shownAt("web", "tab-1")).toBe(other);
  });
});
