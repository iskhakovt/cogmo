/**
 * A pipeline start against a user who leaves the chat while its turn runs:
 * the start and the session transitions over the real stores. The user's move
 * stands (design/pipelines.md → Starting a run).
 */

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { seedProfile, seedUser } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { someoneThere } from "../../test/someone-there.js";
import { clientAddress } from "../../transport/direct/client-address.js";
import { resumeSession } from "../../transport/sessions/resume-session.js";
import { rotateSessions } from "../../transport/sessions/rotate-sessions.js";
import { supersedeSession } from "../../transport/sessions/supersede-session.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { channelSessions } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, turns } from "../store/schema.js";
import { startPipelineRun } from "./start-run.js";
import { DrizzlePipelineRunStore, DrizzlePipelineStore } from "./store/index.js";
import { validPipelineDefinition } from "./test-fixtures.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();
const pipelineStore = new DrizzlePipelineStore();
const stores = { transportStore, agentStore };

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterAll(async () => {
  await close();
});
beforeEach(async () => {
  await truncateAll(db);
});

/** The conversation the address's active session is on, or null with none. */
async function conversationAt(at: { channelId: string; platformAddress: string }) {
  const [active] = await db
    .select({ conversationId: channelSessions.conversationId })
    .from(channelSessions)
    .where(
      and(
        eq(channelSessions.channelId, at.channelId),
        eq(channelSessions.platformAddress, at.platformAddress),
        eq(channelSessions.status, "active"),
      ),
    );
  return active?.conversationId ?? null;
}

/** A user whose Telegram chat, or Web UI tab, asked, in an open turn, for a pipeline to be started. */
async function askToStart(opts: { gated: boolean; fromTab?: boolean }) {
  const userId = await seedUser(tx);
  const profileId = await seedProfile(tx);
  const newConversation = async () =>
    (await tx((trx) => agentStore.createConversation(trx, { userId, profileId, isPrivate: true })))
      .id;
  /** A chat of the user's on a channel of its own. */
  const openChat = async (
    type: string,
    conversationId: string,
    platformAddress: string,
    receive: "routed" | "all" = "routed",
  ) => {
    return tx(async (trx) => {
      const channel = await transportStore.createChannel(trx, {
        type,
        credentials: {},
        identityMode: "mapped",
      });
      const { session } = await transportStore.swapSession(trx, channel.id, platformAddress, {
        conversationId,
        receive,
      });
      return { channelId: channel.id, platformAddress, sessionId: session.id };
    });
  };

  const origin = await newConversation();
  const chat = opts.fromTab
    ? await openChat("web", origin, "tab-1", "all")
    : await openChat("telegram", origin, "42");
  const at = { channelId: chat.channelId, platformAddress: chat.platformAddress };
  const inbound = await tx((trx) =>
    transportStore.persistInbound(trx, {
      source: "user",
      channelSessionId: chat.sessionId,
      conversationId: origin,
      content: "run it",
      platformTs: new Date(),
    }),
  );
  const [turn] = await db
    .insert(turns)
    .values({
      conversationId: origin,
      executionKey: "origin",
      batchSource: "user",
      status: "open",
      inboundIds: [inbound.id],
      deferredIds: [],
      probedCooldownEpoch: null,
      userMessageId: null,
      settlementWake: "none",
      pauses: 0,
    })
    .returning({ id: turns.id });

  const compiled = validPipelineDefinition();
  compiled.stages = compiled.stages
    .filter(({ kind }) => opts.gated || kind !== "gate")
    .map(({ loop: _loop, ...stage }) => stage);
  await tx(async (trx) => {
    const { id } = await pipelineStore.insertDefinition(trx, {
      userId,
      name: compiled.name,
      sourceText: "text",
      compiled,
    });
    await pipelineStore.activateDefinition(trx, userId, id);
  });

  return {
    origin,
    /** The sessions the turn's reply still goes to. */
    replyTargets: async () =>
      (
        await tx((trx) =>
          transportStore.getSourceSessions(trx, {
            conversationId: origin,
            inboundIds: [inbound.id],
          }),
        )
      ).map(({ id }) => id),
    askedFrom: chat.sessionId,
    openChat,
    newConversation,
    /** The conversation the asking chat is on, or null once it is on none. */
    chatIsOn: () => conversationAt(at),
    startFresh: () =>
      tx((trx) =>
        supersedeSession(stores, trx, {
          ...at,
          userId,
          isPrivate: true,
          profileId,
          defaultProfileId: profileId,
          receive: "routed",
        }),
      ),
    resume: async (conversationId: string) =>
      expectOk(
        await tx((trx) =>
          resumeSession(stores, trx, { ...at, userId, conversationId, receive: "routed" }),
        ),
      ),
    end: () =>
      tx((trx) => transportStore.closeActiveSession(trx, at.channelId, at.platformAddress)),
    /** What a fire does to the chat. */
    systemMove: async () => {
      const conversationId = await newConversation();
      await tx((trx) =>
        rotateSessions(stores, trx, {
          conversationId,
          channels: [{ ...at, receive: "routed" }],
        }),
      );
    },
    start: () =>
      startPipelineRun(
        {
          runInTx: tx,
          pipelineStore,
          runStore: new DrizzlePipelineRunStore(),
          agentStore,
          transportStore,
          owedEvents: new DrizzleOwedEventStore(),
          relay: { wake: vi.fn() },
          isSomeoneThere: someoneThere(() => false),
          gateChannelTypes: new Set(["telegram"]),
        },
        {
          userId,
          profileId,
          name: compiled.name,
          idempotencyKey: "call-1",
          originTurnId: expectDefined(turn, "turn").id,
        },
      ),
  };
}

/** An address of a Direct client, whose feed someone reads. */
const FEED = clientAddress(crypto.randomUUID(), "main");

type Asked = Awaited<ReturnType<typeof askToStart>>;

const LEAVES: ReadonlyArray<{ how: string; leave: (asked: Asked) => Promise<unknown> }> = [
  { how: "/new", leave: (asked) => asked.startFresh() },
  { how: "/end", leave: (asked) => asked.end() },
  {
    how: "/resume of another conversation",
    leave: async (asked) => asked.resume(await asked.newConversation()),
  },
];

describe("startPipelineRun after the user left the chat that asked", () => {
  it.each(LEAVES)("$how: starts nothing and leaves the chat where it is", async ({ leave }) => {
    const asked = await askToStart({ gated: false });
    await leave(asked);
    const before = await asked.chatIsOn();
    const conversationsBefore = await db.$count(conversations);

    const result = await asked.start();

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "chat_left", gates: false });
    expect(await asked.chatIsOn()).toBe(before);
    expect(await db.$count(conversations)).toBe(conversationsBefore);
  });

  it.each(LEAVES)("$how: runs in the user's other chat", async ({ leave }) => {
    const asked = await askToStart({ gated: false });
    const other = await asked.openChat("direct", await asked.newConversation(), FEED);
    await leave(asked);
    const before = await asked.chatIsOn();

    const { conversationId } = expectOk(await asked.start());

    expect(await asked.chatIsOn()).toBe(before);
    expect(await conversationAt(other)).toBe(conversationId);
  });

  it("starts nothing when the only other address is a Direct one no client reads", async () => {
    const asked = await askToStart({ gated: false });
    await asked.openChat("direct", await asked.newConversation(), "console-1234");
    await asked.startFresh();

    expect((await asked.start())._unsafeUnwrapErr()).toEqual({ kind: "chat_left", gates: false });
  });

  it("refuses a gated pipeline when the only chat with buttons is the one left", async () => {
    const asked = await askToStart({ gated: true });
    await asked.openChat("direct", await asked.newConversation(), FEED);
    await asked.startFresh();

    expect((await asked.start())._unsafeUnwrapErr()).toEqual({ kind: "chat_left", gates: true });
  });

  it("takes a chat only a fire has moved since", async () => {
    const asked = await askToStart({ gated: true });
    await asked.systemMove();

    const { conversationId } = expectOk(await asked.start());

    expect(await asked.chatIsOn()).toBe(conversationId);
  });

  it("returns the run it already started when the user leaves before its retry", async () => {
    const asked = await askToStart({ gated: false });
    const started = expectOk(await asked.start());
    await asked.startFresh();
    const before = await asked.chatIsOn();

    expect(expectOk(await asked.start()).runId).toBe(started.runId);
    expect(await asked.chatIsOn()).toBe(before);
  });

  it("starts nothing in an open Web UI tab in place of the chat the user left", async () => {
    const asked = await askToStart({ gated: false });
    const shown = await asked.newConversation();
    const tab = await asked.openChat("web", shown, "tab-1", "all");
    await asked.startFresh();

    expect((await asked.start())._unsafeUnwrapErr()).toEqual({ kind: "chat_left", gates: false });
    expect(await conversationAt(tab)).toBe(shown);
  });
});

describe("startPipelineRun asked for from a Web UI tab", () => {
  it("leaves the tab, and its reply, where they are when the user has another chat", async () => {
    const asked = await askToStart({ gated: false, fromTab: true });
    const chat = await asked.openChat("telegram", await asked.newConversation(), "42");

    const { conversationId } = expectOk(await asked.start());

    expect(await conversationAt(chat)).toBe(conversationId);
    expect(await asked.chatIsOn()).toBe(asked.origin);
    expect(await asked.replyTargets()).toEqual([asked.askedFrom]);
  });

  it("moves the tab of a user with nothing else, and its reply follows", async () => {
    const asked = await askToStart({ gated: false, fromTab: true });

    const { conversationId } = expectOk(await asked.start());

    expect(await asked.chatIsOn()).toBe(conversationId);
    expect(await asked.replyTargets()).toEqual([asked.askedFrom]);
  });
});
