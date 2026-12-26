/**
 * What a system move (a scheduled fire's or a pipeline start's rotation) does
 * to the Web UI's tabs: the chat routes, the web adapter and the delivery
 * router over the real stores.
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
import { WebUiAdapter } from "../transport/adapters/web/index.js";
import { WebStreamRegistry } from "../transport/adapters/web/stream-registry.js";
import type { AttachmentStore } from "../transport/attachment-store.js";
import { createDeliveryRouter } from "../transport/delivery-router.js";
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
  const deps: ChatRouteDeps = {
    transport: mockTransportDeep(
      createSessions({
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
      }),
    ),
    registry,
    ownerHandle: "owner",
    shutdownSignal: shutdown.signal,
    sessionCloses,
  };
  const router = createDeliveryRouter({
    runInTx: tx,
    adapters: new Map([[channelId, { adapter: new WebUiAdapter(registry) }]]),
    transportStore,
  });

  return {
    userId,
    profileId,
    conversationId,
    router,
    isTabOpen: (tab: string) => registry.has(tab),
    /** A tab showing `conversationId`: what its stream wrote, and its disconnect. */
    async openTab(tab: string) {
      const res = mock<ServerResponse>({ destroyed: false, writableEnded: false });
      const path = `/api/chat/${conversationId}/stream`;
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
      source: "wizard",
    });
    await agentStore.insertOrRecoverFire(trx, {
      taskId: task.id,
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
      isTabOpen: user.isTabOpen,
      idleTimeoutMs: 0,
      clock: () => new Date(),
    },
    { taskId, scheduledFor: scheduledFor.toISOString() },
  );
  assertKind(admitted, "dispatched");
  expect(admitted.conversationId).not.toBe(conversationId);
  return admitted.conversationId;
}

describe("a system move, for a user with a chat besides the Web UI", () => {
  it("leaves a tab on the conversation it shows: no foreign text, and its next send accepted", async () => {
    const web = await openWebUi();
    const chat = await openChat(web.conversationId);
    const tab = await web.openTab("tab-1");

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
    await (await web.openTab("tab-1")).disconnect();

    await fireReminder(web);

    expect(await web.sessionOf("tab-1")).toBeUndefined();
  });

  it("leaves nothing active at a tab that disconnects after it", async () => {
    const web = await openWebUi();
    await openChat(web.conversationId);
    const tab = await web.openTab("tab-1");

    await fireReminder(web);
    await tab.disconnect();

    expect(await web.sessionOf("tab-1")).toBeUndefined();
  });
});

describe("a system move, for a user whose only channel is the Web UI", () => {
  it("takes the tab, so the new conversation has someone to reach", async () => {
    const web = await openWebUi();
    await web.openTab("tab-1");

    const moved = await fireReminder(web);

    expect(await web.sessionOf("tab-1")).toMatchObject({ conversationId: moved });
  });

  it("opens no session at a closed tab", async () => {
    const web = await openWebUi();
    await (await web.openTab("tab-1")).disconnect();

    await fireReminder(web);

    expect(await web.sessionOf("tab-1")).toBeUndefined();
  });
});
