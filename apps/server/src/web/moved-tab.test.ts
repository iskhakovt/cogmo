/**
 * What the Web UI's tabs are sent when their conversation changes, by the user
 * or by a system move (a scheduled fire's or a pipeline start's rotation): the
 * chat routes, the web adapter and the delivery router over the real stores.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { mock } from "vitest-mock-extended";
import { admitScheduledFire } from "../agent/scheduling/admit-scheduled-fire.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedConversation, TEST_MODEL } from "../test/agent-store-fixtures.js";
import { assertKind, expectDefined, expectOk } from "../test/assertions.js";
import { mockTransportDeep } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { someoneThere } from "../test/someone-there.js";
import { WebUiAdapter } from "../transport/adapters/web/index.js";
import { WebStreamRegistry } from "../transport/adapters/web/stream-registry.js";
import type { AttachmentStore } from "../transport/attachment-store.js";
import { createDeliveryRouter, type DeliveryRouter } from "../transport/delivery-router.js";
import { createSessions } from "../transport/namespaces/sessions.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { type ChatRouteDeps, handleChat, SessionCloses } from "./chat.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterAll(async () => {
  await close();
});
beforeEach(async () => {
  await truncateAll(db);
});

/** The user's Web UI, its chat routes over the real stores. */
async function openWebUi() {
  const { userId, profileId, conversationId } = await seedConversation(tx);
  const channelId = await seedChannel("web");
  await tx((trx) => transportStore.createWildcardIdentity(trx, { userId, channelId }));
  const registry = new WebStreamRegistry();
  const sessionCloses = new SessionCloses();
  const shutdown = new AbortController();
  onTestFinished(async () => {
    shutdown.abort();
    await sessionCloses.settled();
  });
  const sessions = createSessions({
    channelId,
    runInTx: tx,
    transportStore,
    agentStore,
    defaultProfileId: profileId,
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake: async () => undefined },
    attachments: mock<AttachmentStore>(),
    idleTimeoutMs: 0,
    sessionReceive: "all",
  });
  const deps: ChatRouteDeps = {
    transport: mockTransportDeep(sessions),
    registry,
    ownerHandle: "owner",
    shutdownSignal: shutdown.signal,
    sessionCloses,
  };
  const adapter = new WebUiAdapter(registry, sessions.resolveSession);
  const router = createDeliveryRouter({
    runInTx: tx,
    agentStore,
    adapters: new Map([[channelId, { adapter }]]),
    transportStore,
  });

  return {
    userId,
    profileId,
    conversationId,
    router,
    /** What `deliverSkillResult` asks of a tab it read on the conversation. */
    postSkillResult: (tab: string, conversation: string) =>
      adapter.act({
        kind: "post_skill_result",
        platformAddress: tab,
        messageId: "r-1",
        conversationId: conversation,
        text: "EUR 1.09",
      }),
    isTabOpen: (tab: string) => registry.has(tab),
    /** A tab opening a conversation's stream: what the stream wrote, and its disconnect. */
    async openTab(tab: string, shown: string) {
      const res = mock<ServerResponse>({ destroyed: false, writableEnded: false });
      const path = `/api/chat/${shown}/stream`;
      const req = mock<IncomingMessage>({
        method: "GET",
        url: `${path}?tab=${tab}`,
        destroyed: false,
      });
      await handleChat(req, res, path, deps);
      return {
        written: () => res.write.mock.calls.map(([chunk]) => String(chunk)).join(""),
        async disconnect() {
          const [, listener] = expectDefined(
            res.on.mock.calls.find(([event]) => event === "close"),
            "close listener",
          );
          listener();
          await sessionCloses.settled();
        },
      };
    },
    /** The status of a send from the tab in the view of `conversationId`. */
    async send(tab: string): Promise<number> {
      const res = mock<ServerResponse>();
      const path = `/api/chat/${conversationId}`;
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ text: "hi" }))]), {
        method: "POST",
        url: `${path}?tab=${tab}`,
        headers: { "content-type": "application/json" },
      });
      await handleChat(req as unknown as IncomingMessage, res, path, deps);
      return expectDefined(res.writeHead.mock.calls[0], "a response")[0];
    },
    /** The active session at the tab's address. */
    sessionOf: (tab: string) => tx((trx) => transportStore.resolveSession(trx, channelId, tab)),
  };
}

type WebUi = Awaited<ReturnType<typeof openWebUi>>;

async function seedChannel(type: string): Promise<string> {
  return (
    await tx((trx) =>
      transportStore.createChannel(trx, { type, credentials: {}, identityMode: "fixed" }),
    )
  ).id;
}

/** A Telegram chat the user has on the conversation. */
async function openChat(conversationId: string) {
  const channelId = await seedChannel("telegram");
  await tx((trx) =>
    transportStore.swapSession(trx, channelId, "42", { conversationId, receive: "routed" }),
  );
  return () => tx((trx) => transportStore.resolveSession(trx, channelId, "42"));
}

/** A due reminder, whose fire finds the user's conversation idle and opens its own. */
async function fireReminder(user: {
  userId: string;
  profileId: string;
  conversationId: string;
  isTabOpen: (tab: string) => boolean;
}): Promise<string> {
  const { userId, profileId, conversationId } = user;
  const scheduledFor = new Date("2026-05-14T09:00:00.000Z");
  const taskId = await tx(async (trx) => {
    const { id: inboundId } = await transportStore.persistInbound(trx, {
      source: "scheduled",
      conversationId,
      content: "earlier",
      platformTs: scheduledFor,
      idempotencyKey: "earlier",
    });
    await agentStore.insertMessage(trx, {
      conversationId,
      role: "user",
      content: "earlier",
      profileId,
      model: TEST_MODEL,
      firstInboundMessageId: inboundId,
      lastInboundMessageId: inboundId,
    });
    const task = await agentStore.createScheduledTask(trx, {
      userId,
      profileId,
      kind: "recurring",
      cron: "0 * * * *",
      timezone: "UTC",
      prompt: "stretch",
      nextRunAt: new Date("2026-05-14T10:00:00.000Z"),
      enabled: true,
      lateness: { kind: "next_occurrence" },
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
  const admitted = await admitScheduledFire(
    {
      runInTx: tx,
      agentStore,
      transportStore,
      owedEvents: new DrizzleOwedEventStore(),
      isSomeoneThere: someoneThere(user.isTabOpen),
      idleTimeoutMs: 0,
      clock: () => new Date(),
    },
    { taskId, scheduledFor: scheduledFor.toISOString() },
  );
  assertKind(admitted, "dispatched");
  expect(admitted.conversationId).not.toBe(conversationId);
  return admitted.conversationId;
}

/** Another private conversation of the user's. */
async function anotherConversation(user: { userId: string; profileId: string }): Promise<string> {
  const { userId, profileId } = user;
  return (
    await tx((trx) => agentStore.createConversation(trx, { userId, profileId, isPrivate: true }))
  ).id;
}

/** One iteration of a turn on the conversation, streaming to every tab on it. */
async function startReply(router: DeliveryRouter, conversationId: string) {
  return expectOk(
    await router.prepareIteration(
      { conversationId, streamKey: "turn-1", isPrivate: true, routing: { kind: "broadcast" } },
      { iteration: 1, lease: 1 },
    ),
  );
}

/** The names of the frames a stream wrote, `message` for an unnamed one. */
function eventsOf(written: string): string[] {
  return written
    .split("\n\n")
    .filter((frame) => frame !== "")
    .map((frame) => /^event: (.+)$/m.exec(frame)?.[1] ?? "message");
}

describe("a tab that switches chats while a reply is written", () => {
  it.each([
    ["finishes", { kind: "finish" }],
    ["fails", { kind: "abort", error: "boom" }],
  ] as const)(
    "gets none of the rest in the chat it switched to when the reply %s",
    async (_, ending) => {
      const web = await openWebUi();
      await web.openTab("tab-1", web.conversationId);
      const reply = await startReply(web.router, web.conversationId);
      await reply.push({ type: "text_delta", text: "first half" });

      const other = await web.openTab("tab-1", await anotherConversation(web));
      const opened = other.written();
      await reply.push({ type: "text_delta", text: "second half" });
      await web.router.closeStream("turn-1", ending);

      expect(other.written()).toBe(opened);
    },
  );

  it("gets the rest of the reply when it comes back, and is told to read it whole once stored", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1", web.conversationId);
    const reply = await startReply(web.router, web.conversationId);
    await reply.push({ type: "text_delta", text: "first " });
    await web.openTab("tab-1", await anotherConversation(web));
    await reply.push({ type: "text_delta", text: "second " });

    const back = await web.openTab("tab-1", web.conversationId);
    await reply.push({ type: "text_delta", text: "third" });
    await web.router.closeStream("turn-1", { kind: "finish" });
    web.router.historyChanged(web.conversationId);

    expect(eventsOf(back.written())).toEqual([
      "ready",
      "turn-start",
      "message",
      "turn-end",
      "history-changed",
    ]);
  });

  it("is told of the stored reply when it comes back after the end", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1", web.conversationId);
    await startReply(web.router, web.conversationId);
    await web.openTab("tab-1", await anotherConversation(web));
    await web.router.closeStream("turn-1", { kind: "finish" });

    const back = await web.openTab("tab-1", web.conversationId);
    web.router.historyChanged(web.conversationId);
    expect(eventsOf(back.written())).toEqual(["ready", "history-changed"]);
  });

  it("leaves a second tab on the conversation the whole reply", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1", web.conversationId);
    const second = await web.openTab("tab-2", web.conversationId);
    const reply = await startReply(web.router, web.conversationId);
    await reply.push({ type: "text_delta", text: "first half" });
    await web.openTab("tab-1", await anotherConversation(web));
    await reply.push({ type: "text_delta", text: "second half" });
    await web.router.closeStream("turn-1", { kind: "finish" });

    expect(eventsOf(second.written())).toEqual([
      "ready",
      "turn-start",
      "message",
      "message",
      "turn-end",
    ]);
  });

  it("is not sent back by a skill's result for the conversation it left", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1", web.conversationId);
    const other = await web.openTab("tab-1", await anotherConversation(web));

    await web.postSkillResult("tab-1", web.conversationId);

    expect(eventsOf(other.written())).toEqual(["ready"]);
  });
});

describe("a system move, for a user with a chat besides the Web UI", () => {
  it("leaves a tab on the conversation it shows: no foreign text, and its next send accepted", async () => {
    const web = await openWebUi();
    const chat = await openChat(web.conversationId);
    const tab = await web.openTab("tab-1", web.conversationId);

    const moved = await fireReminder(web);
    const stage = expectOk(
      await web.router.prepareIteration(
        {
          conversationId: moved,
          streamKey: "stage",
          isPrivate: true,
          routing: { kind: "broadcast" },
        },
        { iteration: 1, lease: 1 },
      ),
    );
    await stage.push({ type: "text_delta", text: "from the new conversation" });

    expect(tab.written()).not.toContain("from the new conversation");
    expect(await web.send("tab-1")).toBe(202);
    expect(await chat()).toMatchObject({ conversationId: moved });
  });

  it("opens no session at a closed tab", async () => {
    const web = await openWebUi();
    await openChat(web.conversationId);
    await (await web.openTab("tab-1", web.conversationId)).disconnect();

    await fireReminder(web);

    expect(await web.sessionOf("tab-1")).toBeUndefined();
  });

  it("leaves nothing active at a tab that disconnects after it", async () => {
    const web = await openWebUi();
    await openChat(web.conversationId);
    const tab = await web.openTab("tab-1", web.conversationId);

    await fireReminder(web);
    await tab.disconnect();

    expect(await web.sessionOf("tab-1")).toBeUndefined();
  });
});

describe("a system move, for a user whose only channel is the Web UI", () => {
  it.each([
    ["the new conversation's turn", (web: WebUi, moved: string) => startReply(web.router, moved)],
    ["a skill's result", (web: WebUi, moved: string) => web.postSkillResult("tab-1", moved)],
  ])("sends the tab after %s, showing none of it in the old view", async (_, deliver) => {
    const web = await openWebUi();
    const tab = await web.openTab("tab-1", web.conversationId);
    const moved = await fireReminder(web);

    await deliver(web, moved);

    await expect.poll(() => eventsOf(tab.written())).toEqual(["ready", "moved"]);
    expect(tab.written()).toContain(`event: moved\ndata: ${moved}\n`);
  });

  it("leaves a moved tab where its user went since", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1", web.conversationId);
    const moved = await fireReminder(web);
    const other = await web.openTab("tab-1", await anotherConversation(web));

    await web.postSkillResult("tab-1", moved);

    expect(eventsOf(other.written())).toEqual(["ready"]);
  });

  it("takes the tab, so the new conversation has someone to reach", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1", web.conversationId);

    const moved = await fireReminder(web);

    expect(await web.sessionOf("tab-1")).toMatchObject({ conversationId: moved });
  });

  it("opens no session at a closed tab", async () => {
    const web = await openWebUi();
    await (await web.openTab("tab-1", web.conversationId)).disconnect();

    await fireReminder(web);

    expect(await web.sessionOf("tab-1")).toBeUndefined();
  });
});
