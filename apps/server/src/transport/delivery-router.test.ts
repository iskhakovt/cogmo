import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../llm/types.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import {
  fakeRunInTx,
  mockAdapter,
  mockStreamHandle,
  mockStreamingAdapter,
  mockTransportStore,
} from "../test/factories.js";
import { renderTelegramHtml } from "./adapters/telegram/render.js";
import {
  type AdapterEntry,
  createDeliveryRouter,
  pushOrThrow,
  type RoutingContext,
} from "./delivery-router.js";
import type { Session } from "./store/index.js";
import type { ChannelSessionReceive } from "./store/schema.js";
import type { StreamHandle } from "./types.js";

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

describe("createDeliveryRouter", () => {
  it("fans out push/finish to streaming adapters", async () => {
    const handle = mockStreamHandle();
    const streaming = mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle) });
    const adapters = new Map([["ch-1", { adapter: streaming }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.push(textDelta);
    await delivery.finish();

    expect(handle.push).toHaveBeenCalledWith(textDelta);
    expect(handle.finish).toHaveBeenCalled();
  });

  it("delivers batch to non-streaming adapters", async () => {
    const batch = mockAdapter();
    const adapters = new Map([["ch-1", { adapter: batch }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.deliverBatch("full response");

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", "full response");
  });

  it("partitions mixed adapters correctly", async () => {
    const handle = mockStreamHandle();
    const streaming = mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle) });
    const batch = mockAdapter();
    const adapters = new Map<string, any>([
      ["ch-stream", { adapter: streaming }],
      ["ch-batch", { adapter: batch }],
    ]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi
        .fn()
        .mockResolvedValue([session("s1", "ch-stream"), session("s2", "ch-batch")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.push(textDelta);
    await delivery.deliverBatch("full response");

    // Streaming adapter got push, not deliver
    expect(handle.push).toHaveBeenCalledWith(textDelta);
    expect(streaming.stop).not.toHaveBeenCalled();

    // Batch adapter got deliver, not push
    expect(batch.deliver).toHaveBeenCalledWith("addr-s2", "full response");
  });

  it("handles no sessions gracefully", async () => {
    const adapters = new Map<string, AdapterEntry>();
    const transportStore = mockTransportStore();

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    // All methods are no-ops
    await delivery.push(textDelta);
    await delivery.finish();
    await delivery.abort("error");
    await delivery.deliverBatch("content");
  });

  it("calls abort on all stream handles on error", async () => {
    const handle1 = mockStreamHandle();
    const handle2 = mockStreamHandle();
    const s1 = mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle1) });
    const s2 = mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle2) });
    const adapters = new Map<string, any>([
      ["ch-1", { adapter: s1 }],
      ["ch-2", { adapter: s2 }],
    ]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1"), session("s2", "ch-2")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.abort("LLM failed");

    expect(handle1.abort).toHaveBeenCalledWith("LLM failed");
    expect(handle2.abort).toHaveBeenCalledWith("LLM failed");
  });

  it("passes the stream key to openStream for retry dedup", async () => {
    const streaming = mockStreamingAdapter();
    const adapters = new Map([["ch-1", { adapter: streaming }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    await router.prepare(ctx({ streamKey: "run-abc" }));

    expect(streaming.openStream).toHaveBeenCalledWith("addr-s1", "run-abc", undefined);
  });

  it("skips sessions with unknown channel adapter", async () => {
    const adapters = new Map<string, AdapterEntry>(); // empty — no adapters registered
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-unknown")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    // No errors, just no-ops
    await delivery.push(textDelta);
    await delivery.finish();
    await delivery.deliverBatch("content");
  });

  it("asks getSourceSessions for the sessions of the turn's inbounds", async () => {
    const transportStore = mockTransportStore();
    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters: new Map(),
      transportStore,
    });

    await router.prepare(ctx({ routing: { kind: "reply", inboundIds: ["inb-1", "inb-5"] } }));

    expect(transportStore.getSourceSessions).toHaveBeenCalledWith(expect.anything(), {
      conversationId: "conv-1",
      inboundIds: ["inb-1", "inb-5"],
    });
  });

  it("merges source + receive-all sessions for private conversations", async () => {
    const handle = mockStreamHandle();
    const streaming = mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle) });
    const batch = mockAdapter();
    const adapters = new Map<string, any>([
      ["ch-stream", { adapter: streaming }],
      ["ch-batch", { adapter: batch }],
    ]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-stream")]),
      getReceiveAllSessions: vi.fn().mockResolvedValue([session("s2", "ch-batch", "all")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx({ isPrivate: true }));

    await delivery.push(textDelta);
    await delivery.deliverBatch("response");

    expect(handle.push).toHaveBeenCalledWith(textDelta);
    expect(batch.deliver).toHaveBeenCalledWith("addr-s2", "response");
  });

  it("skips receive-all for non-private conversations", async () => {
    const batch = mockAdapter();
    const adapters = new Map<string, any>([
      ["ch-source", { adapter: batch }],
      ["ch-webui", { adapter: mockAdapter() }],
    ]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-source")]),
      getReceiveAllSessions: vi.fn().mockResolvedValue([session("s2", "ch-webui", "all")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx({ isPrivate: false }));

    await delivery.deliverBatch("response");

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", "response");
    // getReceiveAllSessions should not even be called
    expect(transportStore.getReceiveAllSessions).not.toHaveBeenCalled();
  });

  it("deduplicates when a session appears in both source and receive-all", async () => {
    const batch = mockAdapter();
    const adapters = new Map<string, any>([["ch-1", { adapter: batch }]]);
    // Same session ID in both lists
    const shared = session("s1", "ch-1", "all");
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([shared]),
      getReceiveAllSessions: vi.fn().mockResolvedValue([shared]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx({ isPrivate: true }));

    await delivery.deliverBatch("response");

    // Should deliver once, not twice
    expect(batch.deliver).toHaveBeenCalledTimes(1);
  });

  it("calls renderOutput before deliver when present", async () => {
    const batch = mockAdapter();
    const renderOutput = vi.fn().mockReturnValue({ text: "<b>rendered</b>", parseMode: "HTML" });
    const adapters = new Map([["ch-1", { adapter: batch, renderOutput }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.deliverBatch("**rendered**");

    expect(renderOutput).toHaveBeenCalledWith("**rendered**");
    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "<b>rendered</b>",
      parseMode: "HTML",
    });
  });

  it("passes raw markdown when renderOutput is not set", async () => {
    const batch = mockAdapter();
    const adapters = new Map([["ch-1", { adapter: batch }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.deliverBatch("plain markdown");

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", "plain markdown");
  });

  it("hasBatchTargets() returns false when all sessions are streaming", async () => {
    const streaming = mockStreamingAdapter();
    const adapters = new Map([["ch-1", { adapter: streaming }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    expect(delivery.hasBatchTargets()).toBe(false);
  });

  it("hasBatchTargets() returns true when any session uses a batch adapter", async () => {
    const batch = mockAdapter();
    const streaming = mockStreamingAdapter();
    const adapters = new Map<string, any>([
      ["ch-1", { adapter: streaming }],
      ["ch-2", { adapter: batch }],
    ]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1"), session("s2", "ch-2")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    expect(delivery.hasBatchTargets()).toBe(true);
  });

  it("hasBatchTargets() returns false when there are no sessions at all", async () => {
    const transportStore = mockTransportStore();
    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters: new Map(),
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    expect(delivery.hasBatchTargets()).toBe(false);
  });

  it("forwards images to adapter when renderOutput is present", async () => {
    const batch = mockAdapter();
    const renderOutput = vi.fn().mockReturnValue({ text: "<b>text</b>", parseMode: "HTML" });
    const adapters = new Map([["ch-1", { adapter: batch, renderOutput }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    const images = [{ data: Buffer.from([1, 2]), mediaType: "image/png" }];
    await delivery.deliverBatch("text", images);

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "<b>text</b>",
      parseMode: "HTML",
      images,
    });
  });

  it("wraps content in RenderedMessage when images present but no renderOutput", async () => {
    const batch = mockAdapter();
    const adapters = new Map([["ch-1", { adapter: batch }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    const images = [{ data: Buffer.from([1, 2]), mediaType: "image/png" }];
    await delivery.deliverBatch("plain text", images);

    // No renderOutput → normally raw string, but images require a RenderedMessage wrapper
    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "plain text",
      images,
    });
  });

  it("still passes raw string when no images and no renderOutput", async () => {
    const batch = mockAdapter();
    const adapters = new Map([["ch-1", { adapter: batch }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.deliverBatch("plain text");

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", "plain text");
  });

  it("forwards documents alongside renderOutput", async () => {
    const batch = mockAdapter();
    const renderOutput = vi.fn().mockReturnValue({ text: "<b>text</b>", parseMode: "HTML" });
    const adapters = new Map([["ch-1", { adapter: batch, renderOutput }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    const documents = [
      { data: Buffer.from("body"), mediaType: "text/markdown", name: "report.md" },
    ];
    await delivery.deliverBatch("text", undefined, documents);

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "<b>text</b>",
      parseMode: "HTML",
      documents,
    });
  });

  it("wraps content in RenderedMessage when documents present but no renderOutput", async () => {
    const batch = mockAdapter();
    const adapters = new Map([["ch-1", { adapter: batch }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    const documents = [
      { data: Buffer.from("body"), mediaType: "text/markdown", name: "report.md" },
    ];
    await delivery.deliverBatch("plain text", undefined, documents);

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "plain text",
      documents,
    });
  });

  it("forwards images and documents together when both present", async () => {
    const batch = mockAdapter();
    const adapters = new Map([["ch-1", { adapter: batch }]]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    const images = [{ data: Buffer.from([1, 2]), mediaType: "image/png" }];
    const documents = [
      { data: Buffer.from("body"), mediaType: "text/markdown", name: "report.md" },
    ];
    await delivery.deliverBatch("plain text", images, documents);

    expect(batch.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "plain text",
      images,
      documents,
    });
  });

  describe("voice fan-out", () => {
    it("canDeliverVoice() returns false when no adapter implements sendVoice", async () => {
      const batch = mockAdapter();
      const adapters = new Map([["ch-1", { adapter: batch }]]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters,
        transportStore,
      });
      const delivery = await router.prepare(ctx());

      expect(delivery.canDeliverVoice()).toBe(false);
    });

    it("canDeliverVoice() returns true when an adapter implements sendVoice", async () => {
      const batch = mockAdapter({ sendVoice: vi.fn().mockResolvedValue(undefined) });
      const adapters = new Map([["ch-1", { adapter: batch }]]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters,
        transportStore,
      });
      const delivery = await router.prepare(ctx());

      expect(delivery.canDeliverVoice()).toBe(true);
    });

    it("StreamingAdapter that also implements sendVoice streams and counts as voice-capable", async () => {
      const handle = mockStreamHandle();
      const streamingWithVoice = mockStreamingAdapter({
        openStream: vi.fn().mockResolvedValue(handle),
        sendVoice: vi.fn().mockResolvedValue(undefined),
      });
      const adapters = new Map([["ch-tg", { adapter: streamingWithVoice }]]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-tg")]),
      });

      const router = createDeliveryRouter({ runInTx: fakeRunInTx, adapters, transportStore });
      const delivery = await router.prepare(ctx());

      await delivery.push(textDelta);
      expect(handle.push).toHaveBeenCalledWith(textDelta);
      expect(delivery.streamCoverage()).toEqual([
        { sessionId: "s1", carried: true, mediaSent: [] },
      ]);
      expect(delivery.canDeliverVoice()).toBe(true);
    });
  });

  describe("streamCoverage", () => {
    /** A router over one stream session `s1`, whose adapter hands out `handles` in turn. */
    function streamRouter(...handles: StreamHandle[]) {
      const openStream = vi.fn();
      for (const handle of handles) openStream.mockResolvedValueOnce(handle);
      const adapters = new Map<string, AdapterEntry>([
        ["ch-stream", { adapter: mockStreamingAdapter({ openStream }) }],
        ["ch-batch", { adapter: mockAdapter() }],
      ]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-stream"), session("s2", "ch-batch")]),
      });
      return createDeliveryRouter({ runInTx: fakeRunInTx, adapters, transportStore });
    }

    it("names the stream sessions, not the batch targets, carrying nothing before content", async () => {
      const router = streamRouter(mockStreamHandle());
      const delivery = await router.prepare(ctx());

      await delivery.push({ type: "status", message: "thinking" });
      await delivery.push({ type: "text_delta", text: "" });

      expect(delivery.streamCoverage()).toEqual([
        { sessionId: "s1", carried: false, mediaSent: [] },
      ]);
    });

    it("carries a session whose handle received content, across the key's prepares", async () => {
      const handle = mockStreamHandle();
      const router = streamRouter(handle, handle);

      await (await router.prepare(ctx())).push(textDelta);
      const later = await router.prepare(ctx());

      expect(later.streamCoverage()).toEqual([{ sessionId: "s1", carried: true, mediaSent: [] }]);
    });

    it("carries nothing on a handle that replaced an earlier one, or whose push failed", async () => {
      const router = streamRouter(
        mockStreamHandle(),
        mockStreamHandle({ push: vi.fn().mockResolvedValue(err("chat not found")) }),
        mockStreamHandle(),
      );
      await (await router.prepare(ctx())).push(textDelta);

      const failing = await router.prepare(ctx());
      await failing.push(textDelta);
      expect(failing.streamCoverage()).toEqual([
        { sessionId: "s1", carried: false, mediaSent: [] },
      ]);

      const fresh = await router.prepare(ctx());
      await fresh.push(textDelta);
      expect(fresh.streamCoverage()).toEqual([{ sessionId: "s1", carried: false, mediaSent: [] }]);
    });

    it("reports the media the session's handle says it sent", async () => {
      const router = streamRouter(
        mockStreamHandle({ sentMedia: vi.fn().mockReturnValue(["generated/a.png"]) }),
      );
      const delivery = await router.prepare(ctx());
      await delivery.push({ type: "tool_result", name: "generate_image", output: "{}" });

      expect(delivery.streamCoverage()).toEqual([
        { sessionId: "s1", carried: true, mediaSent: ["generated/a.png"] },
      ]);
    });

    it("counts a replacing handle as carrying nothing even when it streamed the whole reply", async () => {
      // An iteration retried after a failed push streams the full reply again on
      // the new handle; the router can't tell that from a tail, so it is owed.
      const router = streamRouter(
        mockStreamHandle({ push: vi.fn().mockResolvedValue(err("chat not found")) }),
        mockStreamHandle(),
      );
      await (await router.prepare(ctx())).push(textDelta);

      const retried = await router.prepare(ctx());
      await retried.push(textDelta);

      expect(retried.streamCoverage()).toEqual([
        { sessionId: "s1", carried: false, mediaSent: [] },
      ]);
    });

    it("keeps each stream key's coverage apart", async () => {
      const router = streamRouter(mockStreamHandle(), mockStreamHandle());
      await (await router.prepare(ctx({ streamKey: "run-a" }))).push(textDelta);

      const other = await router.prepare(ctx({ streamKey: "run-b" }));

      expect(other.streamCoverage()).toEqual([{ sessionId: "s1", carried: false, mediaSent: [] }]);
    });

    it("rebuilds an evicted stream key as uncovered, its handle still reporting its media", async () => {
      const handles = new Map<string, StreamHandle>();
      const openStream = vi.fn(async (_address: string, streamKey: string) => {
        const handle =
          handles.get(streamKey) ??
          mockStreamHandle({ sentMedia: vi.fn().mockReturnValue([`generated/${streamKey}.png`]) });
        handles.set(streamKey, handle);
        return handle;
      });
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map([["ch-stream", { adapter: mockStreamingAdapter({ openStream }) }]]),
        transportStore: mockTransportStore({
          getSourceSessions: vi.fn().mockResolvedValue([session("s1", "ch-stream")]),
        }),
      });
      // 257 keys, one past the cap of 256: the first is evicted.
      for (let run = 0; run <= 256; run++) {
        await (await router.prepare(ctx({ streamKey: `run-${run}` }))).push(textDelta);
      }

      const last = await router.prepare(ctx({ streamKey: "run-256" }));
      const first = await router.prepare(ctx({ streamKey: "run-0" }));

      expect(last.streamCoverage()).toEqual([
        { sessionId: "s1", carried: true, mediaSent: ["generated/run-256.png"] },
      ]);
      expect(first.streamCoverage()).toEqual([
        { sessionId: "s1", carried: false, mediaSent: ["generated/run-0.png"] },
      ]);
    });
  });

  describe("the handle fence and coverage at close", () => {
    /**
     * A router over stream sessions `s1` and `s2`, whose adapter keeps one
     * handle per address and key, as Telegram's does, until `replace` drops it.
     */
    function fencedRouter(sessions: ReadonlyArray<Session> = [session("s1", "ch-stream")]) {
      const handles = new Map<string, StreamHandle>();
      const opened: StreamHandle[] = [];
      const openStream = vi.fn(async (address: string, streamKey: string) => {
        const key = `${address}:${streamKey}`;
        const held = handles.get(key);
        if (held !== undefined) return held;
        const handle = mockStreamHandle({
          sentMedia: vi.fn().mockReturnValue([`generated/${address}.png`]),
        });
        handles.set(key, handle);
        opened.push(handle);
        return handle;
      });
      const getSourceSessions = vi.fn().mockResolvedValue(sessions);
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map([["ch-stream", { adapter: mockStreamingAdapter({ openStream }) }]]),
        transportStore: mockTransportStore({ getSourceSessions }),
      });
      return {
        router,
        openStream,
        getSourceSessions,
        handle: (index: number) => expectDefined(opened[index], `handle ${index}`),
        replace: (address: string, streamKey: string, handle: StreamHandle) => {
          handles.set(`${address}:${streamKey}`, handle);
          opened.push(handle);
        },
      };
    }

    const text = (value: string): StreamEvent => ({ type: "text_delta", text: value });

    it("passes the iteration's lease and drops a smaller lease's pushes", async () => {
      const { router, handle } = fencedRouter();
      const live = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      const late = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));

      expect((await late.push(text("late"))).isOk()).toBe(true);
      await live.push(text("live"));

      expect(handle(0).push).toHaveBeenCalledTimes(1);
      expect(handle(0).push).toHaveBeenCalledWith(text("live"));
    });

    it("takes back a smaller lease's pushes ahead of the larger lease's first push", async () => {
      const { router, handle } = fencedRouter();
      const first = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await first.push(text("Hel"));
      await first.push({ type: "tool_start", id: "toolu_1", name: "web_search", input: {} });
      const retry = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      await first.push(text("lo"));
      await retry.push(text("Hi"));
      await retry.push(text("!"));

      expect(vi.mocked(handle(0).push).mock.calls.map(([event]) => event)).toEqual([
        text("Hel"),
        { type: "tool_start", id: "toolu_1", name: "web_search", input: {} },
        { type: "retract", text: "Hel", toolUseIds: ["toolu_1"] },
        text("Hi"),
        text("!"),
      ]);
    });

    it("accepts nothing more for a sealed iteration, while appends still pass", async () => {
      const { router, handle } = fencedRouter();
      const stale = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      const iteration = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      await iteration.push(text("a"));

      expect(await stale.seal()).toEqual({ kind: "stale", lease: 12 });
      expect(await iteration.seal()).toEqual({ kind: "sealed" });
      await iteration.push(text("b"));
      const append = expectOk(await router.prepareAppend(ctx()));
      await append.push(text("card"));

      expect(vi.mocked(handle(0).push).mock.calls.map(([event]) => event)).toEqual([
        text("a"),
        text("card"),
      ]);
    });

    it("reports a session opened by iteration 1 and carried through every sealed iteration", async () => {
      const { router, handle } = fencedRouter([
        session("s1", "ch-stream"),
        session("s2", "ch-stream"),
      ]);
      const first = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      await first.seal();
      const second = expectOk(await router.prepareIteration(ctx(), { iteration: 2, lease: 13 }));
      await second.push(text("b"));
      await second.seal();

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(1).finish).toHaveBeenCalledTimes(1);
      expect(closed).toEqual({
        sessions: [
          {
            sessionId: "s1",
            openedAtIteration: 1,
            replaced: false,
            carried: true,
            closedCleanly: true,
            mediaSent: ["generated/addr-s1.png"],
            iterations: [
              { iteration: 1, lease: 11, complete: true, tookBack: false },
              { iteration: 2, lease: 13, complete: true, tookBack: false },
            ],
          },
          {
            sessionId: "s2",
            openedAtIteration: 1,
            replaced: false,
            carried: true,
            closedCleanly: true,
            mediaSent: ["generated/addr-s2.png"],
            iterations: [
              { iteration: 1, lease: 11, complete: true, tookBack: false },
              { iteration: 2, lease: 13, complete: true, tookBack: false },
            ],
          },
        ],
        sealed: [
          { iteration: 1, lease: 11 },
          { iteration: 2, lease: 13 },
        ],
      });
    });

    it("reports the iteration that opened a session's handle, and none for an append's", async () => {
      const { router, getSourceSessions } = fencedRouter();
      getSourceSessions.mockResolvedValueOnce([]);
      expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      expectOk(await router.prepareIteration(ctx(), { iteration: 2, lease: 21 }));
      getSourceSessions.mockResolvedValueOnce([session("s2", "ch-stream")]);
      expectOk(await router.prepareAppend(ctx({ streamKey: "run-2" })));

      const opened = await router.closeStream("run-1", { kind: "finish" });
      const appended = await router.closeStream("run-2", { kind: "finish" });

      expect(opened.sessions.map((s) => [s.sessionId, s.openedAtIteration])).toEqual([["s1", 2]]);
      expect(appended.sessions.map((s) => [s.sessionId, s.openedAtIteration])).toEqual([
        ["s2", null],
      ]);
    });

    it("reports a handle that replaced the session's earlier one", async () => {
      const { router, handle, replace } = fencedRouter();
      const first = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await first.push(text("a"));
      replace("addr-s1", "run-1", mockStreamHandle());
      const retry = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      await retry.push(text("a"));
      await retry.seal();

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(handle(0).finish).not.toHaveBeenCalled();
      expect(handle(1).finish).toHaveBeenCalledTimes(1);
      expect(closed.sessions).toEqual([
        expect.objectContaining({ sessionId: "s1", openedAtIteration: 1, replaced: true }),
      ]);
    });

    it("reports a session whose handle failed to close, and one that carried nothing", async () => {
      const { router, handle } = fencedRouter([
        session("s1", "ch-stream"),
        session("s2", "ch-stream"),
      ]);
      const iteration = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await iteration.push({ type: "status", message: "thinking" });
      vi.mocked(handle(0).finish).mockResolvedValue(err("chat not found"));

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(closed.sessions.map((s) => [s.sessionId, s.carried, s.closedCleanly])).toEqual([
        ["s1", false, false],
        ["s2", false, true],
      ]);
      expect(closed.sealed).toEqual([]);
    });

    it("aborts every handle on an abort ending", async () => {
      const { router, handle } = fencedRouter();
      expectOk(await router.prepareAppend(ctx()));

      await router.closeStream("run-1", { kind: "abort", error: "turn failed" });

      expect(handle(0).abort).toHaveBeenCalledWith("turn failed");
      expect(handle(0).finish).not.toHaveBeenCalled();
    });

    it("refuses prepares on a closed key, opening no handle, and drops pushes from handles already open", async () => {
      const { router, handle, openStream } = fencedRouter();
      const iteration = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      const append = expectOk(await router.prepareAppend(ctx()));

      await router.closeStream("run-1", { kind: "finish" });
      await iteration.push(text("late"));
      await append.push(text("late card"));

      expect(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 })).toEqual(
        err({ kind: "stream_closed" }),
      );
      expect(await router.prepareAppend(ctx())).toEqual(err({ kind: "stream_closed" }));
      expect(handle(0).push).not.toHaveBeenCalled();
      expect(openStream).toHaveBeenCalledTimes(2);
    });

    it("opens no handle for a prepare the key closed under while it resolved its sessions", async () => {
      const { router, getSourceSessions, openStream } = fencedRouter();
      let resolve: (sessions: ReadonlyArray<Session>) => void = () => undefined;
      getSourceSessions.mockReturnValueOnce(
        new Promise((r) => {
          resolve = r;
        }),
      );
      const preparing = router.prepareIteration(ctx(), { iteration: 1, lease: 11 });
      await vi.waitFor(() => expect(getSourceSessions).toHaveBeenCalled());
      const closing = router.closeStream("run-1", { kind: "finish" });
      resolve([session("s1", "ch-stream")]);

      expect(await preparing).toEqual(err({ kind: "stream_closed" }));
      expect(await closing).toEqual({ sessions: [], sealed: [] });
      expect(openStream).not.toHaveBeenCalled();
    });

    it("returns a copy of the first close's report on a repeat, ending each handle once", async () => {
      const { router, handle } = fencedRouter();
      const iteration = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await iteration.push(text("a"));
      await iteration.seal();

      const first = await router.closeStream("run-1", { kind: "finish" });
      const reported = structuredClone(first);
      expectDefined(first.sessions[0], "s1").carried = false;
      const repeat = await router.closeStream("run-1", { kind: "abort", error: "late" });

      expect(repeat).toEqual(reported);
      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(0).abort).not.toHaveBeenCalled();
    });

    it("reports no sessions for a key this process never opened", async () => {
      const { router } = fencedRouter();

      expect(await router.closeStream("run-elsewhere", { kind: "finish" })).toEqual({
        sessions: [],
        sealed: [],
      });
    });

    it("returns a fenced push's delivery failure", async () => {
      const { router, handle } = fencedRouter();
      const iteration = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).push).mockResolvedValue(err("chat not found"));

      expect(await iteration.push(text("a"))).toEqual(
        err({ failures: [{ sessionId: "s1", reason: "chat not found" }] }),
      );
    });
    /** The events `handle` was pushed, in order. */
    function pushed(handle: StreamHandle): ReadonlyArray<StreamEvent> {
      return vi.mocked(handle.push).mock.calls.map(([event]) => event);
    }

    /** A push mock whose take-backs settle a macrotask later, as a chat API call would. */
    function slowRetracts() {
      return vi.fn(async (event: StreamEvent): Promise<Result<void, string>> => {
        if (event.type === "retract") await new Promise((r) => setTimeout(r, 0));
        return ok(undefined);
      });
    }

    it("takes back only what a handle was delivered when a lease takes over mid take-back, and drops the superseded lease's later push", async () => {
      const { router, handle } = fencedRouter();
      const at11 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).push).mockImplementation(slowRetracts());
      await at11.push(text("a"));
      const at12 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      const pushing = at12.push(text("b"));
      const at13 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 13 }));
      const atTakeover = [...pushed(handle(0))];
      await pushing;
      await at12.push(text("late"));
      await at13.push(text("c"));

      expect(atTakeover).toEqual([
        text("a"),
        { type: "retract", text: "a", toolUseIds: [] },
        text("b"),
        { type: "retract", text: "b", toolUseIds: [] },
      ]);
      expect(pushed(handle(0))).toEqual([...atTakeover, text("c")]);
    });

    it("keeps each session's take-back to what it received when one session's take-back fails", async () => {
      const { router, handle } = fencedRouter([
        session("s1", "ch-stream"),
        session("s2", "ch-stream"),
      ]);
      const at11 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      // s1's take-backs fail; its other pushes go through.
      vi.mocked(handle(0).push).mockImplementation(async (event) =>
        event.type === "retract" ? err("chat not found") : ok(undefined),
      );
      const at12 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      await at12.push(text("b"));
      const at13 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 13 }));
      await at13.push(text("c"));

      expect(pushed(handle(1))).toEqual([
        text("a"),
        { type: "retract", text: "a", toolUseIds: [] },
        text("b"),
        { type: "retract", text: "b", toolUseIds: [] },
        text("c"),
      ]);
      expect(pushed(handle(0)).filter((event) => event.type !== "retract")).toEqual([text("a")]);
      expect(
        pushed(handle(0)).flatMap((event) => (event.type === "retract" ? [event.text] : [])),
      ).toEqual(["a", "a", "a", "a"]);
    });

    it("sends no take-back to a session that joins at the larger lease", async () => {
      const { router, handle, getSourceSessions } = fencedRouter();
      const at11 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      getSourceSessions.mockResolvedValue([session("s1", "ch-stream"), session("s2", "ch-stream")]);
      const at12 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      await at12.push(text("b"));

      expect(pushed(handle(0))).toEqual([
        text("a"),
        { type: "retract", text: "a", toolUseIds: [] },
        text("b"),
      ]);
      expect(pushed(handle(1))).toEqual([text("b")]);
    });

    it("takes back, and reports at the superseded lease, a session the larger lease's routing left out", async () => {
      const { router, handle, getSourceSessions } = fencedRouter([
        session("s1", "ch-stream"),
        session("s2", "ch-stream"),
      ]);
      const at11 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      getSourceSessions.mockResolvedValue([session("s2", "ch-stream")]);
      const at12 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));
      await at12.push(text("b"));
      await at12.seal();

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(pushed(handle(0))).toEqual([
        text("a"),
        { type: "retract", text: "a", toolUseIds: [] },
      ]);
      expect(closed.sessions.map(({ sessionId, iterations }) => [sessionId, iterations])).toEqual([
        ["s1", [{ iteration: 1, lease: 11, complete: true, tookBack: true }]],
        ["s2", [{ iteration: 1, lease: 12, complete: true, tookBack: true }]],
      ]);
      expect(closed.sealed).toEqual([{ iteration: 1, lease: 12 }]);
    });

    it("reports a session absent from an iteration's routing without that iteration", async () => {
      const { router, getSourceSessions } = fencedRouter([
        session("s1", "ch-stream"),
        session("s2", "ch-stream"),
      ]);
      for (const iteration of [1, 2, 3]) {
        if (iteration === 2) getSourceSessions.mockResolvedValueOnce([session("s2", "ch-stream")]);
        const at = expectOk(
          await router.prepareIteration(ctx(), { iteration, lease: iteration * 10 + 1 }),
        );
        await at.push(text(`t${iteration}`));
        await at.seal();
      }

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(
        closed.sessions.map(({ sessionId, iterations }) => [
          sessionId,
          iterations.map(({ iteration }) => iteration),
        ]),
      ).toEqual([
        ["s1", [1, 3]],
        ["s2", [1, 2, 3]],
      ]);
    });

    it("takes back a smaller lease's text and tool card when the larger lease seals without pushing", async () => {
      const { router, handle } = fencedRouter();
      const at11 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      await at11.push(text("a"));
      await at11.push({ type: "tool_start", id: "toolu_1", name: "web_search", input: {} });
      const at12 = expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 12 }));

      expect(await at12.seal()).toEqual({ kind: "sealed" });
      expect(pushed(handle(0)).at(-1)).toEqual({
        type: "retract",
        text: "a",
        toolUseIds: ["toolu_1"],
      });
    });

    it("ends the handles once, with the first close's ending, when two closes race", async () => {
      const { router, handle } = fencedRouter();
      expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      vi.mocked(handle(0).finish).mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 0));
        return ok(undefined);
      });

      const [finished, aborted] = await Promise.all([
        router.closeStream("run-1", { kind: "finish" }),
        router.closeStream("run-1", { kind: "abort", error: "turn failed" }),
      ]);

      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(handle(0).abort).not.toHaveBeenCalled();
      expect(aborted).toEqual(finished);
    });

    it("keeps an open key's handles past the bound on kept keys, so its close ends them", async () => {
      const { router, handle } = fencedRouter();
      expectOk(await router.prepareIteration(ctx(), { iteration: 1, lease: 11 }));
      for (let other = 0; other <= 256; other++) {
        const streamKey = `other-${other}`;
        expectOk(await router.prepareAppend(ctx({ streamKey })));
        await router.closeStream(streamKey, { kind: "finish" });
      }

      const closed = await router.closeStream("run-1", { kind: "finish" });

      expect(handle(0).finish).toHaveBeenCalledTimes(1);
      expect(closed.sessions.map(({ sessionId }) => sessionId)).toEqual(["s1"]);
    });
  });

  describe("resolveReplyTargets", () => {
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

      const router = createDeliveryRouter({ runInTx: fakeRunInTx, adapters, transportStore });
      const targets = await router.resolveReplyTargets(ctx());

      expect(targets).toEqual([
        { sessionId: "s1", voice: true, batch: false },
        { sessionId: "s2", voice: false, batch: true },
      ]);
    });

    it("rejects broadcast routing on a non-private conversation", async () => {
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map(),
        transportStore: mockTransportStore(),
      });

      await expect(
        router.resolveReplyTargets(ctx({ isPrivate: false, routing: { kind: "broadcast" } })),
      ).rejects.toThrow("broadcast routing is not allowed");
    });
  });

  describe("sendToSession", () => {
    const audio = { audio: Buffer.from([1, 2, 3]), mediaType: "audio/ogg" };
    const image = { data: Buffer.from([9]), mediaType: "image/png" };

    function routerFor(entry: AdapterEntry | undefined, found: Session | null) {
      const adapters = new Map<string, AdapterEntry>(entry === undefined ? [] : [["ch-1", entry]]);
      const transportStore = mockTransportStore({
        getSession: vi.fn().mockResolvedValue(found ?? undefined),
      });
      return createDeliveryRouter({ runInTx: fakeRunInTx, adapters, transportStore });
    }

    it("sends the text and its media, rendered, through the session's batch deliver", async () => {
      const adapter = mockAdapter();
      const router = routerFor(
        { adapter, renderOutput: (markdown) => ({ text: `<${markdown}>` }) },
        session("s1", "ch-1"),
      );

      const sent = await router.sendToSession("s1", {
        kind: "text",
        content: "hi",
        images: [image],
      });

      expect(sent.isOk()).toBe(true);
      expect(adapter.deliver).toHaveBeenCalledWith("addr-s1", { text: "<hi>", images: [image] });
    });

    it("sends the voice clip through the session's sendVoice", async () => {
      const sendVoice = vi.fn().mockResolvedValue(undefined);
      const router = routerFor(
        { adapter: mockStreamingAdapter({ sendVoice }) },
        session("s1", "ch-1"),
      );

      expect((await router.sendToSession("s1", { kind: "voice", audio })).isOk()).toBe(true);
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

      expect(await router.sendToSession("s1", outbound)).toEqual(err({ kind: "refused" }));
    });

    it("refuses a session closed since the reply was planned, calling no adapter", async () => {
      const adapter = mockAdapter({ sendVoice: vi.fn().mockResolvedValue(undefined) });
      const router = routerFor({ adapter }, { ...session("s1", "ch-1"), status: "closed" });

      expect(await router.sendToSession("s1", { kind: "text", content: "hi" })).toEqual(
        err({ kind: "refused" }),
      );
      expect(await router.sendToSession("s1", { kind: "voice", audio })).toEqual(
        err({ kind: "refused" }),
      );
      expect(adapter.deliver).not.toHaveBeenCalled();
      expect(adapter.sendVoice).not.toHaveBeenCalled();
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

        expect(await router.sendToSession("s1", { kind: "text", content })).toEqual(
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

      const sent = await router.sendToSession("s1", { kind: "text", content: "", images: [image] });

      expect(sent.isOk()).toBe(true);
      expect(adapter.deliver).toHaveBeenCalledOnce();
    });

    it("rejects when the adapter fails, for the caller's retry", async () => {
      const adapter = mockAdapter({ deliver: vi.fn().mockRejectedValue(new Error("down")) });
      const router = routerFor({ adapter }, session("s1", "ch-1"));

      await expect(router.sendToSession("s1", { kind: "text", content: "hi" })).rejects.toThrow(
        "down",
      );
    });
  });

  describe("stream fan-out when a handle fails", () => {
    /** A failing Telegram-like handle first, a healthy web-like one second. */
    async function prepareWith(failing: StreamHandle) {
      const healthy = mockStreamHandle();
      const adapters = new Map<string, AdapterEntry>([
        [
          "ch-tg",
          { adapter: mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(failing) }) },
        ],
        [
          "ch-web",
          { adapter: mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(healthy) }) },
        ],
      ]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-tg"), session("s2", "ch-web")]),
      });
      const router = createDeliveryRouter({ runInTx: fakeRunInTx, adapters, transportStore });
      return { delivery: await router.prepare(ctx()), healthy };
    }

    /** The failure a fan-out reported, whether it came back as a value or a rejection. */
    async function outcome(call: Promise<unknown>): Promise<unknown> {
      return call.then(
        (result) => result,
        (e: unknown) => e,
      );
    }

    it("aborts every handle when one rejects, and reports the one that failed", async () => {
      const { delivery, healthy } = await prepareWith(
        mockStreamHandle({ abort: vi.fn().mockRejectedValue(new Error("telegram down")) }),
      );

      const aborted = await outcome(delivery.abort("LLM failed"));

      expect(healthy.abort).toHaveBeenCalledWith("LLM failed");
      expect(aborted).toEqual(err({ failures: [{ sessionId: "s1", reason: "telegram down" }] }));
    });

    it("finishes every handle when one reports a failure", async () => {
      const { delivery, healthy } = await prepareWith(
        mockStreamHandle({ finish: vi.fn().mockResolvedValue(err("chat not found")) }),
      );

      const finished = await outcome(delivery.finish());

      expect(healthy.finish).toHaveBeenCalled();
      expect(finished).toEqual(err({ failures: [{ sessionId: "s1", reason: "chat not found" }] }));
    });

    it("pushes to every handle when one reports a failure", async () => {
      const { delivery, healthy } = await prepareWith(
        mockStreamHandle({ push: vi.fn().mockResolvedValue(err("bot was blocked by the user")) }),
      );

      const pushed = await outcome(delivery.push(textDelta));

      expect(healthy.push).toHaveBeenCalledWith(textDelta);
      expect(pushed).toEqual(
        err({ failures: [{ sessionId: "s1", reason: "bot was blocked by the user" }] }),
      );
    });

    it("pushOrThrow throws the fan-out's failure after every handle has the event", async () => {
      const { delivery, healthy } = await prepareWith(
        mockStreamHandle({ push: vi.fn().mockResolvedValue(err("chat not found")) }),
      );

      await expect(pushOrThrow(delivery, textDelta)).rejects.toThrow(
        new Error("stream delivery failed: chat not found"),
      );
      expect(healthy.push).toHaveBeenCalledWith(textDelta);
    });

    it("reports every failing handle, having called them all at once", async () => {
      const telegram = Promise.withResolvers<Result<void, string>>();
      const web = Promise.withResolvers<Result<void, string>>();
      const webPush = vi.fn().mockReturnValue(web.promise);
      const adapters = new Map<string, AdapterEntry>([
        [
          "ch-tg",
          {
            adapter: mockStreamingAdapter({
              openStream: vi
                .fn()
                .mockResolvedValue(
                  mockStreamHandle({ push: vi.fn().mockReturnValue(telegram.promise) }),
                ),
            }),
          },
        ],
        [
          "ch-web",
          {
            adapter: mockStreamingAdapter({
              openStream: vi.fn().mockResolvedValue(mockStreamHandle({ push: webPush })),
            }),
          },
        ],
      ]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-tg"), session("s2", "ch-web")]),
      });
      const delivery = await createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters,
        transportStore,
      }).prepare(ctx());

      const pushed = delivery.push(textDelta);
      // The second handle has the event while the first is still out.
      await Promise.resolve();
      expect(webPush).toHaveBeenCalledWith(textDelta);
      web.resolve(err("tab gone"));
      telegram.resolve(err("chat not found"));

      expect(await pushed).toEqual(
        err({
          failures: [
            { sessionId: "s1", reason: "chat not found" },
            { sessionId: "s2", reason: "tab gone" },
          ],
        }),
      );
    });

    it("reports success when every handle succeeds", async () => {
      const { delivery } = await prepareWith(mockStreamHandle());

      expect(await delivery.push(textDelta)).toEqual(ok(undefined));
      expect(await delivery.finish()).toEqual(ok(undefined));
      expect(await delivery.abort("x")).toEqual(ok(undefined));
    });
  });

  describe("a reply whose stream failed to finish", () => {
    /** A Telegram-shaped target that streams and delivers, then a web-shaped one that only streams. */
    async function prepareWithFailedFinish(deliver = vi.fn().mockResolvedValue(undefined)) {
      const failing = mockStreamHandle({
        finish: vi.fn().mockResolvedValue(err("chat not found")),
      });
      const telegram = {
        ...mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(failing) }),
        deliver,
      };
      const adapters = new Map<string, AdapterEntry>([
        [
          "ch-tg",
          {
            adapter: telegram,
            renderOutput: (markdown: string) => ({ text: `<b>${markdown}</b>`, parseMode: "HTML" }),
          },
        ],
        ["ch-web", { adapter: mockStreamingAdapter() }],
      ]);
      const transportStore = mockTransportStore({
        getSourceSessions: vi
          .fn()
          .mockResolvedValue([session("s1", "ch-tg"), session("s2", "ch-web")]),
      });
      const router = createDeliveryRouter({ runInTx: fakeRunInTx, adapters, transportStore });
      return { delivery: await router.prepare(ctx()), deliver };
    }

    it("delivers the reply, rendered and without media, through the target's batch deliver", async () => {
      const { delivery, deliver } = await prepareWithFailedFinish();

      const finished = await delivery.finish();
      expect(finished).toEqual(err({ failures: [{ sessionId: "s1", reason: "chat not found" }] }));
      await delivery.deliverUnstreamed(["s1"], "the reply");

      expect(deliver).toHaveBeenCalledExactlyOnceWith("addr-s1", {
        text: "<b>the reply</b>",
        parseMode: "HTML",
      });
    });

    it("skips a session whose adapter has no batch deliver", async () => {
      const { delivery, deliver } = await prepareWithFailedFinish();

      await expect(delivery.deliverUnstreamed(["s2"], "the reply")).resolves.toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
    });

    it("rejects when the delivery fails, so its step retries", async () => {
      const { delivery } = await prepareWithFailedFinish(
        vi.fn().mockRejectedValue(new Error("Too Many Requests: retry after 40")),
      );

      await expect(delivery.deliverUnstreamed(["s1"], "the reply")).rejects.toThrow(
        "retry after 40",
      );
    });
  });

  describe("kind: 'broadcast'", () => {
    it("rejects broadcast routing on non-private conversations", async () => {
      // Defense-in-depth: broadcasting on a group thread would leak
      // proactive context into unrelated chats. Today's only broadcast
      // caller (scheduled fires) only targets private conversations; the
      // guard catches any future call site that breaks the invariant.
      const transportStore = mockTransportStore();
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map(),
        transportStore,
      });
      await expect(
        router.prepare(ctx({ routing: { kind: "broadcast" }, isPrivate: false })),
      ).rejects.toThrow(/broadcast/i);
      expect(transportStore.getActiveSessionsForConversation).not.toHaveBeenCalled();
      expect(transportStore.getSourceSessions).not.toHaveBeenCalled();
    });

    it("uses getActiveSessionsForConversation instead of getSourceSessions", async () => {
      const batch = mockAdapter();
      const adapters = new Map([["ch-1", { adapter: batch }]]);
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
        getSourceSessions: vi.fn().mockResolvedValue([]), // must NOT be consulted
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters,
        transportStore,
      });
      const delivery = await router.prepare(ctx({ routing: { kind: "broadcast" } }));
      await delivery.deliverBatch("morning briefing");

      expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
        expect.anything(),
        "conv-1",
      );
      expect(transportStore.getSourceSessions).not.toHaveBeenCalled();
      expect(batch.deliver).toHaveBeenCalledWith("addr-s1", "morning briefing");
    });

    it("still merges receive: 'all' overlay for private conversations", async () => {
      const batch1 = mockAdapter();
      const batch2 = mockAdapter();
      const adapters = new Map([
        ["ch-1", { adapter: batch1 }],
        ["ch-web", { adapter: batch2 }],
      ]);
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([session("s1", "ch-1")]),
        getReceiveAllSessions: vi.fn().mockResolvedValue([session("s-web", "ch-web", "all")]),
        getSourceSessions: vi.fn().mockResolvedValue([]),
      });

      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters,
        transportStore,
      });
      const delivery = await router.prepare(
        ctx({ routing: { kind: "broadcast" }, isPrivate: true }),
      );
      await delivery.deliverBatch("hello");

      expect(batch1.deliver).toHaveBeenCalledWith("addr-s1", "hello");
      expect(batch2.deliver).toHaveBeenCalledWith("addr-s-web", "hello");
    });
  });

  // notifyConversation — used by handle-message's onFailure handler. Reaches
  // every active session on the conversation regardless of source-routing,
  // since failure notification has no inbound cursor to anchor against.
  describe("notifyConversation", () => {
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
        adapters,
        transportStore,
      });
      await router.notifyConversation("conv-1", "we hit an error");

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
        adapters,
        transportStore,
      });
      await router.notifyConversation("conv-1", "**err**");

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
        adapters,
        transportStore,
      });
      // Should not throw — streaming-only adapters are skipped.
      await router.notifyConversation("conv-1", "we hit an error");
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
        adapters,
        transportStore,
      });
      await router.notifyConversation("conv-1", "we hit an error");

      expect(ok.deliver).toHaveBeenCalledWith("addr-s2", "we hit an error");
    });

    it("is a no-op when there are no active sessions", async () => {
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi.fn().mockResolvedValue([]),
      });
      const router = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map(),
        transportStore,
      });
      await router.notifyConversation("conv-1", "we hit an error");
    });
  });

  it("renders per-adapter independently in multi-channel delivery", async () => {
    const telegramAdapter = mockAdapter();
    const directAdapter = mockAdapter();
    const renderHtml = vi.fn().mockReturnValue({ text: "<b>hi</b>", parseMode: "HTML" });
    const adapters = new Map<string, any>([
      ["ch-tg", { adapter: telegramAdapter, renderOutput: renderHtml }],
      ["ch-direct", { adapter: directAdapter }],
    ]);
    const transportStore = mockTransportStore({
      getSourceSessions: vi
        .fn()
        .mockResolvedValue([session("s1", "ch-tg"), session("s2", "ch-direct")]),
    });

    const router = createDeliveryRouter({
      runInTx: fakeRunInTx,
      adapters,
      transportStore,
    });
    const delivery = await router.prepare(ctx());

    await delivery.deliverBatch("**hi**");

    // Telegram gets rendered HTML
    expect(telegramAdapter.deliver).toHaveBeenCalledWith("addr-s1", {
      text: "<b>hi</b>",
      parseMode: "HTML",
    });
    // Direct gets raw markdown
    expect(directAdapter.deliver).toHaveBeenCalledWith("addr-s2", "**hi**");
  });
});
