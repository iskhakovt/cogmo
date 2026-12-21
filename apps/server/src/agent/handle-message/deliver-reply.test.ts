import { StepError } from "inngest";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Durable } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import { FAKE_TX, fakeReplyDeliveries, fakeRunInTx } from "../../test/factories.js";
import { type FakeDurable, fakeDurable } from "../../test/fake-durable.js";
import type { NewReplyDelivery } from "../../transport/store/index.js";
import { type DeliverReplyArgs, type DeliverReplyDeps, deliverReply } from "./deliver-reply.js";

const ARGS: DeliverReplyArgs = {
  conversationId: "conv-1",
  replyMessageId: "reply-1",
  result: {
    text: "hello",
    messages: [],
    newMessages: [{ role: "assistant", content: "hello" }],
    usage: { inputTokens: 1, outputTokens: 1 },
    model: "model-a",
    iterations: 1,
    streamed: { text: "", toolUseIds: [] },
    requests: { base: "", historyLength: 0, sent: [], diverged: false, violatedAt: null },
  },
  stream: { mediaSent: [], coveredSessionIds: [] },
  voiceBundle: undefined,
  turnLogger: logger,
};

async function setup(deliveries: ReadonlyArray<NewReplyDelivery>) {
  const store = fakeReplyDeliveries();
  await store.store.insertReplyDeliveries(FAKE_TX, {
    replyMessageId: "reply-1",
    ownerWorkflowId: "run-1",
    deliveries,
  });
  const deliveryRouter = mock<DeliverReplyDeps["deliveryRouter"]>();
  deliveryRouter.sendToSession.mockResolvedValue(ok(undefined));
  const deps: DeliverReplyDeps = {
    runInTx: fakeRunInTx,
    transportStore: { ...store.store, getVoiceMaxReplyChars: vi.fn().mockResolvedValue(null) },
    attachments: { download: vi.fn() },
    deliveryRouter,
  };
  return { deps, rows: store.rows, deliveryRouter };
}

/**
 * `fakeDurable` whose steps fail for good, as Inngest reports a step out of
 * retries: a body that throws surfaces as a `StepError`.
 */
function exhaustingDurable(): FakeDurable {
  const inner = fakeDurable();
  const run: Durable["run"] = (id, body) =>
    inner.run(id, async () => {
      try {
        return await body();
      } catch (error) {
        throw new StepError(id, error);
      }
    });
  return { ...inner, run };
}

describe("deliverReply", () => {
  it("delivers each owed row in its own step, and none of the rows the stream or the persist settled", async () => {
    const { deps, rows, deliveryRouter } = await setup([
      { sessionId: "s-stream", part: "text", status: "streamed" },
      { sessionId: "s-batch", part: "text", status: "owed" },
      { sessionId: "s-other", part: "text", status: "owed" },
      { sessionId: "s-quiet", part: "voice", status: "skipped", reason: "no_text" },
    ]);
    const step = fakeDurable();

    await deliverReply(step, deps, ARGS);

    expect(step.stepIds()).toEqual(["list-owed-deliveries", "deliver-reply-0", "deliver-reply-1"]);
    expect(deliveryRouter.sendToSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      "s-batch",
      "s-other",
    ]);
    expect(rows.map((row) => row.status)).toEqual([
      "streamed",
      "delivered",
      "delivered",
      "skipped",
    ]);
  });

  it("plans the rows the memoized list names, not the rows still owed", async () => {
    // Two rows are owed now; the list the step memoized named only the second.
    const { deps, rows, deliveryRouter } = await setup([
      { sessionId: "s-one", part: "text", status: "owed" },
      { sessionId: "s-two", part: "text", status: "owed" },
    ]);
    const step = fakeDurable({ memo: { "list-owed-deliveries": ["delivery-2"] } });

    await deliverReply(step, deps, ARGS);

    expect(step.stepIds()).toEqual(["list-owed-deliveries", "deliver-reply-0"]);
    expect(deliveryRouter.sendToSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      "s-two",
    ]);
    expect(rows.map(({ status }) => status)).toEqual(["owed", "delivered"]);
  });

  it("settles a row whose step failed for good as failed, and delivers the rest", async () => {
    const { deps, rows, deliveryRouter } = await setup([
      { sessionId: "s-down", part: "text", status: "owed" },
      { sessionId: "s-up", part: "text", status: "owed" },
    ]);
    deliveryRouter.sendToSession.mockImplementation(async (sessionId) => {
      if (sessionId === "s-down") throw new Error("telegram down");
      return ok(undefined);
    });
    const step = exhaustingDurable();

    await deliverReply(step, deps, ARGS);

    expect(step.stepIds()).toEqual([
      "list-owed-deliveries",
      "deliver-reply-0",
      "fail-delivery-0",
      "deliver-reply-1",
    ]);
    expect(rows.map(({ status, reason }) => ({ status, reason }))).toEqual([
      { status: "failed", reason: "out_of_attempts" },
      { status: "delivered", reason: null },
    ]);
  });

  it("settles a refused row skipped and goes on", async () => {
    const { deps, rows, deliveryRouter } = await setup([
      { sessionId: "s-1", part: "text", status: "owed" },
    ]);
    deliveryRouter.sendToSession.mockResolvedValue(err({ kind: "refused" }));

    await deliverReply(fakeDurable(), deps, ARGS);

    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("fails the step of a row with nothing to send, leaving it owed, and settles it failed at the end", async () => {
    const { deps, rows, deliveryRouter } = await setup([
      { sessionId: "s-1", part: "text", status: "owed" },
    ]);
    deliveryRouter.sendToSession.mockResolvedValue(err({ kind: "nothing_to_send" }));

    await expect(deliverReply(fakeDurable(), deps, ARGS)).rejects.toThrow("nothing_to_send");
    expect(rows[0]).toMatchObject({ status: "owed" });

    await deliverReply(exhaustingDurable(), deps, ARGS);
    expect(rows[0]).toMatchObject({ status: "failed", reason: "out_of_attempts" });
  });

  it("lets an error that isn't a step's final failure through", async () => {
    const { deps, deliveryRouter } = await setup([
      { sessionId: "s-1", part: "text", status: "owed" },
    ]);
    deliveryRouter.sendToSession.mockRejectedValue(new Error("bug"));
    const step = fakeDurable();

    await expect(deliverReply(step, deps, ARGS)).rejects.toThrow("bug");
    expect(step.stepIds()).not.toContain("fail-delivery-0");
  });
});
