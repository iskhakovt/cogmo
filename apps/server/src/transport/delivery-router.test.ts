import { GrammyError } from "grammy";
import { err } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { NoticeIdentity } from "../agent/store/index.js";
import type { StreamEvent } from "../llm/types.js";
import { logger } from "../logger.js";
import { expectOk } from "../test/assertions.js";
import { failedStatement } from "../test/database-error.js";
import {
  fakeRunInTx,
  mockAdapter,
  mockStreamHandle,
  mockStreamingAdapter,
  mockTransportStore,
} from "../test/factories.js";
import { fakeNoticeStore } from "../test/notice-store.js";
import { captureLogLines } from "../test/telegram/harness.js";
import { renderTelegramHtml } from "./adapters/telegram/render.js";
import { type AdapterEntry, createDeliveryRouter, type RoutingContext } from "./delivery-router.js";
import type { Session } from "./store/index.js";
import type { ChannelSessionReceive } from "./store/schema.js";

const textDelta: StreamEvent = { type: "text_delta", text: "hello" };

function session(
  id: string,
  channelId: string,
  receive: ChannelSessionReceive = "routed",
): Session {
  return {
    id,
    channelId,
    platformAddress: `addr-${id}`,
    conversationId: "conv-1",
    status: "active",
    receive,
  };
}

function ctx(overrides?: Partial<RoutingContext>): RoutingContext {
  return {
    conversationId: "conv-1",
    streamKey: "run-1",
    isPrivate: true,
    routing: { kind: "reply", inboundIds: ["inb-1"] },
    ...overrides,
  };
}

const NOTICE: NoticeIdentity = { kind: "turn", key: "turn-notice" };

describe("createDeliveryRouter", () => {
  describe("fenced streams", () => {
    function fencedRouter() {
      const handle = mockStreamHandle();
      const openStream = vi.fn().mockResolvedValue(handle);
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters: new Map([["ch-stream", { adapter: mockStreamingAdapter({ openStream }) }]]),
        transportStore: mockTransportStore({
          getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-stream")]),
        }),
      });
      return { router, handle, openStream };
    }

    it("prepareIteration opens the routing's handles under the stream key and pushes through them", async () => {
      const { router, handle, openStream } = fencedRouter();

      const iteration = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await iteration.push(textDelta);

      expect(openStream).toHaveBeenCalledWith("addr-s1", "run-1", undefined, ctx().conversationId);
      expect(handle.push).toHaveBeenCalledWith(textDelta);
    });

    it("prepareAppend pushes through the routing's handles", async () => {
      const { router, handle } = fencedRouter();

      const append = expectOk(await router.prepareAppend(ctx()));
      await append.push(textDelta);

      expect(handle.push).toHaveBeenCalledWith(textDelta);
    });

    it("closeStream ends the key's handles and reports them", async () => {
      const { router, handle } = fencedRouter();
      expectOk(await router.prepareAppend(ctx()));

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(handle.finish).toHaveBeenCalledTimes(1);
      expect(closed.sessions.map(({ sessionId }) => sessionId)).toEqual(["s1"]);
    });
  });

  describe("historyChanged", () => {
    it("tells each streaming adapter that listens, and leaves the others alone", () => {
      const historyChanged = vi.fn();
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters: new Map([
          ["ch-batch", { adapter: mockAdapter() }],
          ["ch-stream", { adapter: mockStreamingAdapter() }],
          ["ch-web", { adapter: { ...mockStreamingAdapter(), historyChanged } }],
        ]),
        transportStore: mockTransportStore(),
      });

      router.historyChanged("conv-1");

      expect(historyChanged).toHaveBeenCalledExactlyOnceWith("conv-1");
    });
  });

  describe("resolveReplyTargets", () => {
    /** A router over one batch channel, `ch-1`, whose store holds these sessions. */
    function targetsRouter(sessions: {
      source?: Session[];
      active?: Session[];
      receiveAll?: Session[];
    }) {
      const transportStore = mockTransportStore({
        getSourceSessions: vi.fn().mockResolvedValue(sessions.source ?? []),
        getActiveSessionsForConversation: vi.fn().mockResolvedValue(sessions.active ?? []),
        getReceiveAllSessions: vi.fn().mockResolvedValue(sessions.receiveAll ?? []),
      });
      const adapters = new Map([["ch-1", { adapter: mockAdapter() }]]);
      return {
        router: createDeliveryRouter({
          runInTx: fakeRunInTx,
          agentStore: fakeNoticeStore(),
          adapters,
          transportStore,
        }),
        transportStore,
      };
    }

    it("names the routing's sessions with their voice and batch capability, skipping unknown adapters", async () => {
      const adapters = new Map<string, AdapterEntry>([
        ["ch-voice", { adapter: mockStreamingAdapter({ sendVoice: vi.fn() }) }],
        ["ch-text", { adapter: mockAdapter() }],
      ]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi
          .fn()
          .mockResolvedValue([
            session("s1", "ch-voice"),
            session("s2", "ch-text"),
            session("s3", "ch-gone"),
          ]),
        getReceiveAllSessions: vi.fn().mockResolvedValue([session("s2", "ch-text", "all")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters,
        transportStore,
      });
      const targets = await router.resolveReplyTargets(ctx());

      expect(targets).toEqual([
        { sessionId: "s1", voice: true, batch: false },
        { sessionId: "s2", voice: false, batch: true },
      ]);
    });

    it("asks getSourceSessions for the sessions of the turn's inbounds", async () => {
      const { router, transportStore } = targetsRouter({});

      await router.resolveReplyTargets(
        ctx({ routing: { kind: "reply", inboundIds: ["inb-1", "inb-5"] } }),
      );

      expect(transportStore.getSourceSessions).toHaveBeenCalledWith(expect.anything(), {
        conversationId: "conv-1",
        inboundIds: ["inb-1", "inb-5"],
      });
      expect(transportStore.getActiveSessionsForConversation).not.toHaveBeenCalled();
    });

    it("adds the receive-all sessions of a private conversation, each session once", async () => {
      const shared = session("s1", "ch-1", "all");
      const { router } = targetsRouter({
        source: [shared],
        receiveAll: [shared, session("s-web", "ch-1", "all")],
      });

      const targets = await router.resolveReplyTargets(ctx({ isPrivate: true }));

      expect(targets.map(({ sessionId }) => sessionId)).toEqual(["s1", "s-web"]);
    });

    it("asks for no receive-all session of a shared conversation", async () => {
      const { router, transportStore } = targetsRouter({
        source: [session("s1", "ch-1")],
        receiveAll: [session("s-web", "ch-1", "all")],
      });

      const targets = await router.resolveReplyTargets(ctx({ isPrivate: false }));

      expect(targets.map(({ sessionId }) => sessionId)).toEqual(["s1"]);
      expect(transportStore.getReceiveAllSessions).not.toHaveBeenCalled();
    });

    it("broadcasts to every active session and the receive-all ones, never the source sessions", async () => {
      const { router, transportStore } = targetsRouter({
        active: [session("s1", "ch-1")],
        receiveAll: [session("s-web", "ch-1", "all")],
      });

      const targets = await router.resolveReplyTargets(ctx({ routing: { kind: "broadcast" } }));

      expect(targets.map(({ sessionId }) => sessionId)).toEqual(["s1", "s-web"]);
      expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
        expect.anything(),
        "conv-1",
      );
      expect(transportStore.getSourceSessions).not.toHaveBeenCalled();
    });

    it("rejects broadcast routing on a non-private conversation, reading no session", async () => {
      const { router, transportStore } = targetsRouter({});

      await expect(
        router.resolveReplyTargets(ctx({ isPrivate: false, routing: { kind: "broadcast" } })),
      ).rejects.toThrow("broadcast routing is not allowed");
      expect(transportStore.getActiveSessionsForConversation).not.toHaveBeenCalled();
      expect(transportStore.getSourceSessions).not.toHaveBeenCalled();
    });
  });

  describe("sendToSession", () => {
    const audio = { audio: Buffer.from([1, 2, 3]), mediaType: "audio/ogg" };
    const image = { data: Buffer.from([9]), mediaType: "image/png", path: "generated/a.png" };

    function routerFor(entry: AdapterEntry | undefined, found: Session | null) {
      const adapters = new Map<string, AdapterEntry>(entry === undefined ? [] : [["ch-1", entry]]);
      const transportStore = mockTransportStore({
        getReplySession: vi.fn().mockResolvedValue(found ?? undefined),
      });
      return createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters,
        transportStore,
      });
    }

    it("sends the text and its media, rendered, through the session's batch deliver", async () => {
      const adapter = mockAdapter();
      const router = routerFor(
        { adapter, renderOutput: (markdown) => ({ text: `<${markdown}>` }) },
        session("s1", "ch-1"),
      );

      const sent = await router.sendToSession(
        "s1",
        { kind: "text", content: "hi", images: [image] },
        null,
      );

      expect(sent.isOk()).toBe(true);
      expect(adapter.deliver).toHaveBeenCalledWith("addr-s1", { text: "<hi>", images: [image] });
    });

    it("sends media as a RenderedMessage of the raw text when the channel has no renderer", async () => {
      const document = { data: Buffer.from([7]), mediaType: "application/pdf", name: "a.pdf" };
      const adapter = mockAdapter();
      const router = routerFor({ adapter }, session("s1", "ch-1"));

      await router.sendToSession(
        "s1",
        { kind: "text", content: "**hi**", images: [image], documents: [document] },
        null,
      );

      expect(adapter.deliver).toHaveBeenCalledWith("addr-s1", {
        text: "**hi**",
        images: [image],
        documents: [document],
      });
    });

    it("passes the delivery context to deliver and sendVoice, and none for a notice", async () => {
      const deliver = vi.fn().mockResolvedValue(undefined);
      const sendVoice = vi.fn().mockResolvedValue(undefined);
      const router = routerFor(
        { adapter: mockAdapter({ deliver, sendVoice }) },
        session("s1", "ch-1"),
      );
      const context = { messageId: "m-1" };

      await router.sendToSession("s1", { kind: "text", content: "hi" }, context);
      await router.sendToSession("s1", { kind: "voice", audio }, context);
      await router.sendToSession("s1", { kind: "text", content: "note" }, null);

      expect(deliver.mock.calls).toEqual([
        ["addr-s1", "hi", context],
        ["addr-s1", "note"],
      ]);
      expect(sendVoice.mock.calls).toEqual([["addr-s1", audio, context]]);
    });

    it("sends the voice clip through the session's sendVoice", async () => {
      const sendVoice = vi.fn().mockResolvedValue(undefined);
      const router = routerFor(
        { adapter: mockStreamingAdapter({ sendVoice }) },
        session("s1", "ch-1"),
      );

      expect((await router.sendToSession("s1", { kind: "voice", audio }, null)).isOk()).toBe(true);
      expect(sendVoice).toHaveBeenCalledWith("addr-s1", audio);
    });

    it.each([
      ["no session", undefined, null, { kind: "text", content: "hi" }],
      ["no adapter", undefined, session("s1", "ch-1"), { kind: "text", content: "hi" }],
      [
        "an adapter without batch deliver",
        { adapter: mockStreamingAdapter() },
        session("s1", "ch-1"),
        { kind: "text", content: "hi" },
      ],
      [
        "an adapter without sendVoice",
        { adapter: mockAdapter() },
        session("s1", "ch-1"),
        { kind: "voice", audio },
      ],
    ] as const)("refuses for %s", async (_label, entry, found, outbound) => {
      const router = routerFor(entry, found);

      expect(await router.sendToSession("s1", outbound, null)).toEqual(err({ kind: "refused" }));
    });

    it.each([
      [
        "an inline image alone, under Telegram's renderer",
        renderTelegramHtml,
        "![alt](https://img.png)",
      ],
      ["whitespace, under Telegram's renderer", renderTelegramHtml, "  \n\t "],
      ["no text, unrendered", undefined, ""],
    ] as const)(
      "sends nothing for a text part that renders to nothing: %s",
      async (_label, renderOutput, content) => {
        const adapter = mockAdapter();
        const router = routerFor(
          { adapter, ...(renderOutput !== undefined && { renderOutput }) },
          session("s1", "ch-1"),
        );

        expect(await router.sendToSession("s1", { kind: "text", content }, null)).toEqual(
          err({ kind: "nothing_to_send" }),
        );
        expect(adapter.deliver).not.toHaveBeenCalled();
      },
    );

    it("sends a part with no text but an attachment", async () => {
      const adapter = mockAdapter();
      const router = routerFor(
        { adapter, renderOutput: renderTelegramHtml },
        session("s1", "ch-1"),
      );

      const sent = await router.sendToSession(
        "s1",
        { kind: "text", content: "", images: [image] },
        null,
      );

      expect(sent.isOk()).toBe(true);
      expect(adapter.deliver).toHaveBeenCalledOnce();
    });

    it("rejects when the adapter fails, for the caller's retry", async () => {
      const adapter = mockAdapter({ deliver: vi.fn().mockRejectedValue(new Error("down")) });
      const router = routerFor({ adapter }, session("s1", "ch-1"));

      await expect(
        router.sendToSession("s1", { kind: "text", content: "hi" }, null),
      ).rejects.toThrow("down");
    });
  });

  // notifyConversation — used by the turn's failure and cooldown notices and
  // the pipeline's. Reaches every active session on the conversation
  // regardless of source-routing, since a notice has no inbound cursor to
  // anchor against.
  describe("notifyTurn", () => {
    it("reaches the conversation's active sessions and the chats that asked, each once", async () => {
      const adapter = mockAdapter();
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
        getSourceSessions: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-1"), session("moved", "ch-1")]),
      });
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters: new Map([["ch-1", { adapter }]]),
        transportStore,
      });

      await router.notifyTurn(
        NOTICE,
        { conversationId: "conv-1", inboundIds: ["inb-1"] },
        "notice",
      );

      expect(vi.mocked(adapter.deliver).mock.calls).toEqual([
        ["addr-s1", "notice"],
        ["addr-moved", "notice"],
      ]);
      expect(transportStore.getSourceSessions).toHaveBeenCalledWith(expect.anything(), {
        conversationId: "conv-1",
        inboundIds: ["inb-1"],
      });
    });
  });

  describe("notifyConversation", () => {
    it.each([
      ["sent", vi.fn(async () => {}), ["ch-1"], { status: "sent", reason: null }],
      [
        "refused",
        vi.fn().mockRejectedValue(new Error("refused")),
        ["ch-1"],
        { status: "failed", reason: "post_failed" },
      ],
      ["with no chat", vi.fn(), [], { status: "failed", reason: "no_open_chat" }],
    ])("records a notice %s, and doesn't send it again", async (_case, deliver, chats, outcome) => {
      const agentStore = fakeNoticeStore();
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore,
        adapters: new Map([["ch-1", { adapter: mockAdapter({ deliver }) }]]),
        transportStore: mockTransportStore({
          getActiveSessionsForConversation: vi
            .fn()
            .mockResolvedValue(chats.map((channelId) => session("s1", channelId))),
        }),
      });

      await router.notifyConversation(NOTICE, "conv-1", "the text");
      await router.notifyConversation(NOTICE, "conv-1", "the text");

      expect(agentStore.rows.get(NOTICE.key)).toMatchObject({
        ...outcome,
        conversationId: "conv-1",
        text: "the text",
      });
      expect(deliver).toHaveBeenCalledTimes(chats.length);
    });

    it("delivers to every active session on the conversation", async () => {
      const batch1 = mockAdapter();
      const batch2 = mockAdapter();
      const adapters = new Map<string, any>([
        ["ch-1", { adapter: batch1 }],
        ["ch-2", { adapter: batch2 }],
      ]);
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-1"), session("s2", "ch-2")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters,
        transportStore,
      });
      await router.notifyConversation(NOTICE, "conv-1", "we hit an error");

      expect(batch1.deliver).toHaveBeenCalledWith("addr-s1", "we hit an error");
      expect(batch2.deliver).toHaveBeenCalledWith("addr-s2", "we hit an error");
    });

    it("passes the text through renderOutput when present", async () => {
      const batch = mockAdapter();
      const renderOutput = vi.fn().mockReturnValue({ text: "<b>err</b>", parseMode: "HTML" });
      const adapters = new Map([["ch-1", { adapter: batch, renderOutput }]]);
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters,
        transportStore,
      });
      await router.notifyConversation(NOTICE, "conv-1", "**err**");

      expect(renderOutput).toHaveBeenCalledWith("**err**");
      expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
        text: "<b>err</b>",
        parseMode: "HTML",
      });
    });

    it("skips pure StreamingAdapter sessions (no deliver method, no live stream)", async () => {
      const streamingOnly = mockStreamingAdapter();
      const adapters = new Map([["ch-1", { adapter: streamingOnly }]]);
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters,
        transportStore,
      });
      // Should not throw — streaming-only adapters are skipped.
      await router.notifyConversation(NOTICE, "conv-1", "we hit an error");
    });

    it("swallows per-adapter deliver errors so one bad session doesn't block the rest", async () => {
      const failing = mockAdapter({ deliver: vi.fn().mockRejectedValue(new Error("offline")) });
      const ok = mockAdapter();
      const adapters = new Map<string, any>([
        ["ch-fail", { adapter: failing }],
        ["ch-ok", { adapter: ok }],
      ]);
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-fail"), session("s2", "ch-ok")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters,
        transportStore,
      });
      await router.notifyConversation(NOTICE, "conv-1", "we hit an error");

      expect(ok.deliver).toHaveBeenCalledWith("addr-s2", "we hit an error");
    });

    it("logs a failed deliver's statement error as its SQLSTATE, not the parameters it quotes", async () => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => logger);
      const failing = mockAdapter({
        deliver: vi
          .fn()
          .mockRejectedValue(failedStatement(["secret notice text", "client/main"], "40P01")),
      });
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
      });
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters: new Map([["ch-1", { adapter: failing }]]),
        transportStore,
      });

      await router.notifyConversation(NOTICE, "conv-1", "secret notice text");

      expect(error).toHaveBeenCalledExactlyOnceWith(
        {
          err: {
            name: "DrizzleQueryError",
            code: "40P01",
            frames: expect.any(Array),
          },
          conversationId: "conv-1",
          channelId: "ch-1",
        },
        "notifyConversation: deliver failed",
      );
      error.mockRestore();
    });

    it("logs a channel API's refusal by its name and code, not the message it carries", async () => {
      const lines = captureLogLines();
      const refusal = new GrammyError(
        "Call to 'sendMessage' failed!",
        { ok: false, error_code: 400, description: "Bad Request: chat not found" },
        "sendMessage",
        { chat_id: 42, text: "PLANTED-TEXT" },
      );
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters: new Map([
          ["ch-1", { adapter: mockAdapter({ deliver: vi.fn().mockRejectedValue(refusal) }) }],
        ]),
        transportStore: mockTransportStore({
          getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
        }),
      });

      await router.notifyConversation(NOTICE, "conv-1", "PLANTED-TEXT");
      vi.restoreAllMocks();

      // The refusal, and the notice's outcome.
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({
        err: { name: "GrammyError", code: 400 },
        conversationId: "conv-1",
        channelId: "ch-1",
      });
      expect(lines.join("")).not.toContain("PLANTED-TEXT");
    });

    it("is a no-op when there are no active sessions", async () => {
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([]),
      });
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        agentStore: fakeNoticeStore(),
        adapters: new Map(),
        transportStore,
      });
      await router.notifyConversation(NOTICE, "conv-1", "we hit an error");
    });
  });
});
