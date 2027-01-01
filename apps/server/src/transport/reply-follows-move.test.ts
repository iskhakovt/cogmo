/**
 * A reply still owed to a chat a system move (a fire's or a pipeline start's
 * rotation) took to another conversation: the delivery router and the session
 * transitions over the real stores. The reply follows the chat until the user
 * leaves it (design/transport/sessions.md → Replies follow a move).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverToSession } from "../agent/handle-message/deliver-to-session.js";
import { admitScheduledFire } from "../agent/scheduling/admit-scheduled-fire.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import type { StreamEvent } from "../llm/types.js";
import { logger } from "../logger.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedProfile, seedUser, TEST_MODEL } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { mockAdapter, mockStreamHandle, mockStreamingAdapter } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { someoneThere } from "../test/someone-there.js";
import { createDeliveryRouter, type ReplyRouting } from "./delivery-router.js";
import { clientAddress } from "./direct/client-address.js";
import { revokeDirectClient } from "./direct/revoke-client.js";
import { isStreamCovered } from "./fenced-streams.js";
import { resolveSession } from "./sessions/resolve-session.js";
import { resumeSession } from "./sessions/resume-session.js";
import { rotateSessions } from "./sessions/rotate-sessions.js";
import { supersedeSession } from "./sessions/supersede-session.js";
import { DrizzleTransportStore } from "./store/index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();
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

const delta = (text: string): StreamEvent => ({ type: "text_delta", text });

/** A user's chat at one address, whose message a turn on `conversationId` is answering. */
async function askFromChat(opts: { address?: string; isPrivate?: boolean } = {}) {
  const { address = "chat-1", isPrivate = true } = opts;
  const userId = await seedUser(tx);
  const profileId = await seedProfile(tx);
  const newConversation = async (of: { userId: string; profileId: string; isPrivate: boolean }) =>
    (await tx((trx) => agentStore.createConversation(trx, of))).id;
  const owner = { userId, profileId };
  const conversationId = await newConversation({ ...owner, isPrivate });
  const channelId = (
    await tx((trx) =>
      transportStore.createChannel(trx, {
        type: "direct",
        credentials: {},
        identityMode: "fixed",
      }),
    )
  ).id;
  const sessionId = (
    await tx((trx) =>
      transportStore.swapSession(trx, channelId, address, { conversationId, receive: "routed" }),
    )
  ).session.id;
  const inboundId = (
    await tx((trx) =>
      transportStore.persistInbound(trx, {
        source: "user",
        channelSessionId: sessionId,
        conversationId,
        content: "question",
        platformTs: new Date(),
      }),
    )
  ).id;

  const handle = mockStreamHandle();
  const openStream = vi.fn().mockResolvedValue(handle);
  const adapter = {
    ...mockAdapter(),
    ...mockStreamingAdapter({ openStream }),
    sendVoice: vi.fn().mockResolvedValue(undefined),
  };
  const router = createDeliveryRouter({
    runInTx: tx,
    agentStore,
    adapters: new Map([[channelId, { adapter }]]),
    transportStore,
  });
  const routing: ReplyRouting = {
    conversationId,
    isPrivate,
    routing: { kind: "reply", inboundIds: [inboundId] },
  };
  const at = { channelId, platformAddress: address };

  return {
    conversationId,
    sessionId,
    inboundId,
    handle,
    openStream,
    adapter,
    router,
    routing,
    /** What a fire or a pipeline start does to the chat; for another owner's conversation when given one. */
    async systemMove(to: { userId?: string; profileId?: string } = {}): Promise<string> {
      const conversation = await newConversation({ ...owner, ...to, isPrivate: true });
      await tx((trx) =>
        rotateSessions(stores, trx, {
          conversationId: conversation,
          channels: [{ ...at, receive: "routed" }],
        }),
      );
      return conversation;
    },
    /** A due scheduled task's fire, which finds the conversation idle. */
    async fire(): Promise<void> {
      const scheduledFor = new Date("2026-05-14T09:00:00.000Z");
      const taskId = await tx(async (trx) => {
        await agentStore.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "question",
          profileId,
          model: TEST_MODEL,
          firstInboundMessageId: inboundId,
          lastInboundMessageId: inboundId,
        });
        const task = await agentStore.createScheduledTask(trx, {
          ...owner,
          kind: "recurring",
          cron: "0 * * * *",
          timezone: "UTC",
          prompt: "hourly",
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
          ...stores,
          owedEvents: new DrizzleOwedEventStore(),
          isSomeoneThere: someoneThere(() => false),
          idleTimeoutMs: 0,
          clock: () => new Date(),
        },
        { taskId, scheduledFor: scheduledFor.toISOString() },
      );
      expect(admitted.kind).toBe("dispatched");
      const session = await tx((trx) => transportStore.resolveSession(trx, channelId, address));
      expect(session?.conversationId).not.toBe(conversationId);
    },
    /** The owed `text` row the persisted reply plans for the chat. */
    planDelivery: () =>
      tx(async (trx) => {
        const reply = await agentStore.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
          profileId,
          model: TEST_MODEL,
          firstInboundMessageId: inboundId,
          lastInboundMessageId: inboundId,
        });
        await transportStore.insertReplyDeliveries(trx, {
          replyMessageId: reply.id,
          ownerWorkflowId: "turn-1",
          deliveries: [{ sessionId, part: "text", status: "owed" }],
        });
        return expectDefined(
          (await transportStore.listOwedReplyDeliveries(trx, reply.id))[0],
          "delivery",
        );
      }),
    /** `/new`. */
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
    /** `/resume`. */
    resume: async (conversation: string) =>
      expectOk(
        await tx((trx) =>
          resumeSession(stores, trx, {
            ...at,
            userId,
            conversationId: conversation,
            receive: "routed",
          }),
        ),
      ),
    /** `/end`. */
    end: () => tx((trx) => transportStore.closeActiveSession(trx, channelId, address)),
    at,
    targets: async () =>
      (await router.resolveReplyTargets(routing)).map((target) => target.sessionId),
    send: (text: string) =>
      router.sendToSession(sessionId, { kind: "text", content: text }, { messageId: "m" }),
  };
}

type Chat = Awaited<ReturnType<typeof askFromChat>>;

describe("a reply after a system move", () => {
  it("keeps streaming into the chat's handle, which covers it, under its original session", async () => {
    const chat = await askFromChat();
    const ctx = { ...chat.routing, streamKey: "turn-1" };
    const first = expectOk(await chat.router.prepareIteration(ctx, { iteration: 1, lease: 1 }));
    await first.push(delta("before"));
    await chat.systemMove();
    await first.seal();

    const card = expectOk(await chat.router.prepareAppend(ctx));
    await card.push({ type: "tool_result", name: "start_pipeline", output: "started" });
    const second = expectOk(await chat.router.prepareIteration(ctx, { iteration: 2, lease: 1 }));
    await second.push(delta("Started."));
    await second.seal();
    const closed = await chat.router.closeStream("turn-1", { kind: "finish" });

    expect(vi.mocked(chat.handle.push).mock.calls.map(([event]) => event)).toEqual([
      delta("before"),
      { type: "tool_result", name: "start_pipeline", output: "started" },
      delta("Started."),
    ]);
    expect(closed.sessions.map(({ sessionId }) => sessionId)).toEqual([chat.sessionId]);
    expect(isStreamCovered(expectDefined(closed.sessions[0], "stream"), closed)).toBe(true);
    expect(await chat.targets()).toEqual([chat.sessionId]);
  });

  it("reaches a chat moved before the turn's first iteration", async () => {
    const chat = await askFromChat();
    await chat.systemMove();

    const ctx = { ...chat.routing, streamKey: "turn-1" };
    const first = expectOk(await chat.router.prepareIteration(ctx, { iteration: 1, lease: 1 }));
    await first.push(delta("answer"));

    expect(chat.handle.push).toHaveBeenCalledExactlyOnceWith(delta("answer"));
  });

  it("sends the text, its media and the voice part at the chat's address", async () => {
    const chat = await askFromChat();
    await chat.systemMove();
    const image = { data: Buffer.from("png"), mediaType: "image/png", path: "generated/1.png" };
    const audio = { audio: Buffer.from("ogg"), mediaType: "audio/ogg" };

    const text = await chat.router.sendToSession(
      chat.sessionId,
      { kind: "text", content: "answer", images: [image] },
      { messageId: "m" },
    );
    const voice = await chat.router.sendToSession(
      chat.sessionId,
      { kind: "voice", audio },
      { messageId: "m" },
    );

    expect([text.isOk(), voice.isOk()]).toEqual([true, true]);
    expect(chat.adapter.deliver).toHaveBeenCalledExactlyOnceWith(
      "chat-1",
      { text: "answer", images: [image] },
      { messageId: "m" },
    );
    expect(chat.adapter.sendVoice).toHaveBeenCalledExactlyOnceWith("chat-1", audio, {
      messageId: "m",
    });
  });

  it("follows the move a scheduled fire makes while the turn runs", async () => {
    const chat = await askFromChat();
    await chat.fire();

    expect(await chat.targets()).toEqual([chat.sessionId]);
    expect((await chat.send("answer")).isOk()).toBe(true);
  });

  it("retries a failed send at the chat's address, and sends nothing once one has landed", async () => {
    const chat = await askFromChat();
    const delivery = await chat.planDelivery();
    await chat.systemMove();
    const deliver = () =>
      deliverToSession(
        {
          runInTx: tx,
          transportStore,
          attachments: { download: vi.fn() },
          deliveryRouter: chat.router,
        },
        {
          deliveryId: delivery.id,
          conversationId: chat.conversationId,
          reply: { text: "answer", newMessages: [] },
          streams: [],
          voiceBundle: undefined,
          turnLogger: logger,
        },
      );
    vi.mocked(chat.adapter.deliver).mockRejectedValueOnce(new Error("channel down"));

    await expect(deliver()).rejects.toThrow("channel down");
    expect(expectOk(await deliver())).toEqual({ kind: "delivered" });
    expect(expectOk(await deliver())).toEqual({ kind: "settled", status: "delivered" });

    expect(chat.adapter.deliver).toHaveBeenCalledTimes(2);
    expect(delivery.sessionId).toBe(chat.sessionId);
  });

  it("follows a second move", async () => {
    const chat = await askFromChat();
    await chat.systemMove();
    await chat.systemMove();

    expect(await chat.targets()).toEqual([chat.sessionId]);
    expect((await chat.send("answer")).isOk()).toBe(true);
  });

  it("follows a move for the reply to a message sent after an earlier one", async () => {
    const chat = await askFromChat();
    const run = await chat.systemMove();
    const session = expectDefined(
      await tx((trx) =>
        transportStore.resolveSession(trx, chat.at.channelId, chat.at.platformAddress),
      ),
      "the moved chat's session",
    );
    const { id } = await tx((trx) =>
      transportStore.persistInbound(trx, {
        source: "user",
        channelSessionId: session.id,
        conversationId: run,
        content: "second question",
        platformTs: new Date(),
      }),
    );
    await chat.systemMove();

    const targets = await chat.router.resolveReplyTargets({
      conversationId: run,
      isPrivate: true,
      routing: { kind: "reply", inboundIds: [id] },
    });
    expect(targets.map((target) => target.sessionId)).toEqual([session.id]);
  });
});

describe("a reply after the user leaves the chat", () => {
  const leaving: ReadonlyArray<[string, (chat: Chat) => Promise<unknown>]> = [
    ["/new", (chat) => chat.startFresh()],
    ["/end", (chat) => chat.end()],
    [
      "/resume away and back",
      async (chat) => {
        await chat.startFresh();
        await chat.resume(chat.conversationId);
      },
    ],
    ["/resume of the same conversation", (chat) => chat.resume(chat.conversationId)],
    [
      "/end, then a system move",
      async (chat) => {
        await chat.end();
        await chat.systemMove();
      },
    ],
    [
      "/new, then a system move",
      async (chat) => {
        await chat.startFresh();
        await chat.systemMove();
      },
    ],
  ];

  it.each(leaving)("stops at %s", async (_, leave) => {
    const chat = await askFromChat();
    await leave(chat);
    expect(await chat.targets()).toEqual([]);
    expect((await chat.send("answer"))._unsafeUnwrapErr()).toEqual({ kind: "refused" });
  });

  it.each(leaving)("stops after a system move at %s", async (_, leave) => {
    const chat = await askFromChat();
    await chat.systemMove();
    await leave(chat);
    expect(await chat.targets()).toEqual([]);
    expect((await chat.send("answer"))._unsafeUnwrapErr()).toEqual({ kind: "refused" });
    expect(chat.adapter.deliver).not.toHaveBeenCalled();
  });

  it("stops at the session an idle reset opens after a system move", async () => {
    const chat = await askFromChat();
    await chat.systemMove();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const idle = await tx((trx) =>
      resolveSession(
        { transportStore, agentStore: { getLastMessageTime: async () => new Date(0) } },
        trx,
        { ...chat.at, idleTimeoutMs: 1 },
      ),
    );
    expect(idle).toBeNull();
    await chat.startFresh();

    expect(await chat.targets()).toEqual([]);
  });
});

describe("who a moved chat's reply never reaches", () => {
  it("a revoked client", async () => {
    const { id: client } = expectOk(
      await tx((trx) =>
        transportStore.insertDirectClient(trx, { name: "laptop", tokenHash: "hash" }),
      ),
    );
    const chat = await askFromChat({ address: clientAddress(client, "main") });
    await chat.systemMove();
    expect(await chat.targets()).toEqual([chat.sessionId]);

    expectOk(
      await revokeDirectClient(
        { runInTx: tx, transportStore },
        { name: "laptop", now: new Date() },
      ),
    );

    expect(await chat.targets()).toEqual([]);
    expect((await chat.send("answer")).isErr()).toBe(true);
  });

  it("an address moved to another owner's or another profile's conversation", async () => {
    const toOwner = await askFromChat();
    await toOwner.systemMove({ userId: await seedUser(tx) });
    expect(await toOwner.targets()).toEqual([]);
    await truncateAll(db);

    const toProfile = await askFromChat();
    const profile = expectOk(
      await tx((trx) =>
        agentStore.createProfile(trx, {
          userId: null,
          name: "another",
          basePrompt: "p",
          model: "m",
          toolSet: [],
        }),
      ),
    );
    await toProfile.systemMove({ profileId: profile.id });
    expect(await toProfile.targets()).toEqual([]);
  });

  it("a thread of a shared conversation", async () => {
    const chat = await askFromChat({ isPrivate: false });
    await chat.systemMove();
    expect(await chat.targets()).toEqual([]);
    expect((await chat.send("answer")).isErr()).toBe(true);
  });
});
