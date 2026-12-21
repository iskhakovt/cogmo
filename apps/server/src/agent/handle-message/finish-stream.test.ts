import { ok } from "neverthrow";
import * as R from "remeda";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import type { ReplyTarget } from "../../transport/delivery-router.js";
import type { ClosedSessionStream, ClosedStream } from "../../transport/fenced-streams.js";
import { DrizzleAgentStore } from "../store/index.js";
import { ToolRegistry } from "../tools.js";
import {
  type FinishStreamDeps,
  finishStream,
  STREAM_FAILED_COPY,
  STREAM_STOPPED_COPY,
} from "./finish-stream.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const IMAGE_PATH = "generated/turn-image.png";

function imageTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    name: "generate_image",
    description: "Generates an image.",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
    handler: async () => ok(JSON.stringify({ path: IMAGE_PATH, mediaType: "image/png" })),
  });
  return tools;
}

const IMAGE_ROUND: ScriptStep = {
  frames: [{ type: "tool_start", id: "img1", name: "generate_image", input: { prompt: "a cat" } }],
  stopReason: "tool_use",
  results: [JSON.stringify({ path: IMAGE_PATH, mediaType: "image/png" })],
};
const REPLY: ScriptStep = {
  frames: [{ type: "text_delta", text: "Here it is." }],
  stopReason: "end_turn",
};

/** A session whose stream covered the reply: linked at iteration 1, every push taken, closed cleanly. */
function covered(
  sessionId: string,
  mediaSent: ReadonlyArray<string>,
  iterations: number,
): ClosedSessionStream {
  return {
    sessionId,
    openedAtIteration: 1,
    replaced: false,
    inherited: false,
    carried: true,
    closedCleanly: true,
    mediaSent,
    appendsTaken: 0,
    iterations: R.range(1, iterations + 1).map((iteration) => ({
      iteration,
      lease: 1,
      shows: true,
      complete: true,
      tookBack: false,
    })),
  };
}

function closed(sessions: ReadonlyArray<ClosedSessionStream>, iterations: number): ClosedStream {
  return {
    sessions,
    sealed: R.range(1, iterations + 1).map((iteration) => ({ iteration, lease: 1 })),
    appends: 0,
  };
}

async function setup(script: ReadonlyArray<ScriptStep>, opts: { tools?: ToolRegistry } = {}) {
  const ended = await endedTurn(db, tx, script, opts);
  const deliveryRouter = mockDeliveryRouter();
  const deps: FinishStreamDeps = { runInTx: tx, agentStore: store, deliveryRouter };
  return { ...ended, deps, deliveryRouter };
}

describe("finishStream", () => {
  it("streams a covered session unless its handle left a medium unsent and its adapter can still deliver it", async () => {
    const { deps, deliveryRouter, turnId, turn } = await setup([IMAGE_ROUND, REPLY], {
      tools: imageTools(),
    });
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed(
        [
          covered("sent-all", [IMAGE_PATH], 2),
          covered("batch-owed", [], 2),
          covered("stream-only", [], 2),
          { ...covered("cut-short", [IMAGE_PATH], 2), closedCleanly: false },
        ],
        2,
      ),
    );
    const targets: ReplyTarget[] = [
      { sessionId: "sent-all", voice: false, batch: true },
      { sessionId: "batch-owed", voice: false, batch: true },
      { sessionId: "stream-only", voice: false, batch: false },
      { sessionId: "cut-short", voice: false, batch: true },
    ];
    vi.mocked(deliveryRouter.resolveReplyTargets).mockResolvedValue(targets);

    const finished = await finishStream(deps, { turnId, ending: "complete" });

    expect(finished).toEqual({ streamedSessionIds: ["sent-all", "stream-only"] });
    expect(deliveryRouter.closeStream).toHaveBeenCalledWith(turn.executionKey, { kind: "finish" });
    expect(JSON.stringify(finished)).not.toContain(IMAGE_PATH);
  });

  it("reads no targets when the reply holds no medium a covered handle left unsent", async () => {
    const { deps, deliveryRouter, turnId } = await setup([REPLY]);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(closed([covered("s1", [], 1)], 1));

    const finished = await finishStream(deps, { turnId, ending: "complete" });

    expect(finished).toEqual({ streamedSessionIds: ["s1"] });
    expect(deliveryRouter.resolveReplyTargets).not.toHaveBeenCalled();
  });

  it.each([
    ["stopped", STREAM_STOPPED_COPY],
    ["failed", STREAM_FAILED_COPY],
  ] as const)("aborts the handles on %s with fixed copy and streams none", async (ending, copy) => {
    const { deps, deliveryRouter, turnId, turn } = await setup([REPLY]);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(closed([covered("s1", [], 1)], 1));

    const finished = await finishStream(deps, { turnId, ending });

    expect(finished).toEqual({ streamedSessionIds: [] });
    expect(deliveryRouter.closeStream).toHaveBeenCalledWith(turn.executionKey, {
      kind: "abort",
      error: copy,
    });
  });

  it("streams none for a turn that failed before its stream closed", async () => {
    const { deps, deliveryRouter, turnId, turn, prep } = await setup([REPLY]);
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
        turn.executionKey,
        "internal",
      ),
    );
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(closed([covered("s1", [], 1)], 1));

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      streamedSessionIds: [],
    });
    expect(deliveryRouter.closeStream).toHaveBeenCalledOnce();
  });
});
