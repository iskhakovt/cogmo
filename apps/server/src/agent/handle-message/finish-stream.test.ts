import { ok } from "neverthrow";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import type { ContentFrame } from "../../llm/types.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import type { ClosedSessionStream, ClosedStream } from "../../transport/fenced-streams.js";
import { DrizzleAgentStore } from "../store/index.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { type FinishStreamDeps, finishStream } from "./finish-stream.js";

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

const IMAGES = ["generated/first.png", "generated/second.png"];
const imagePayload = (path: string) => JSON.stringify({ path, mediaType: "image/png" });

function imageTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    retry: "safe",
    requires: "any_turn",
    name: "generate_image",
    description: "Generates an image.",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
    handler: async ({ prompt }) =>
      ok(imagePayload(prompt === "first" ? "generated/first.png" : "generated/second.png")),
  });
  return tools;
}

const say = (text: string): ContentFrame => ({ type: "text_delta", text });
const IMAGE_ROUND: ScriptStep = {
  frames: [
    { type: "tool_start", id: "img1", name: "generate_image", input: { prompt: "first" } },
    { type: "tool_start", id: "img2", name: "generate_image", input: { prompt: "second" } },
  ],
  stopReason: "tool_use",
  results: IMAGES.map(imagePayload),
};
const REPLY: ScriptStep = { frames: [say("Here it is.")], stopReason: "end_turn" };
const TOOL_ROUND: ScriptStep = {
  frames: [say("Looking."), { type: "tool_start", id: "t1", name: "tool_a", input: { q: "x" } }],
  stopReason: "tool_use",
  results: ["ok"],
};

/** A session whose handle covered the stream: linked at iteration 1, every push and append taken, closed cleanly. */
function covered(
  sessionId: string,
  mediaSent: ReadonlyArray<string>,
  iterations: number,
  appends: number,
): ClosedSessionStream {
  return {
    sessionId,
    openedAtIteration: 1,
    replaced: false,
    inherited: false,
    carried: true,
    closedCleanly: true,
    mediaSent,
    appendsTaken: appends,
    iterations: R.range(1, iterations + 1).map((iteration) => ({
      iteration,
      lease: 1,
      shows: true,
      complete: true,
      tookBack: false,
    })),
  };
}

function closed(
  sessions: ReadonlyArray<ClosedSessionStream>,
  iterations: number,
  appends: number,
): ClosedStream {
  return {
    sessions,
    sealed: R.range(1, iterations + 1).map((iteration) => ({ iteration, lease: 1 })),
    appends,
  };
}

async function setup(script: ReadonlyArray<ScriptStep>, opts: { tools?: ToolRegistry } = {}) {
  const ended = await endedTurn(db, tx, script, opts);
  const deliveryRouter = mockDeliveryRouter();
  const deps: FinishStreamDeps = { runInTx: tx, agentStore: store, deliveryRouter };
  return { ...ended, deps, deliveryRouter };
}

describe("finishStream", () => {
  it("reports each session's text coverage and the positions of the media its handle sent", async () => {
    const { deps, deliveryRouter, turnId, turn } = await setup([IMAGE_ROUND, REPLY], {
      tools: imageTools(),
    });
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed(
        [
          covered("both-sent", IMAGES, 2, 0),
          covered("second-sent", ["generated/second.png"], 2, 0),
          { ...covered("cut-short", ["generated/first.png"], 2, 0), closedCleanly: false },
        ],
        2,
        0,
      ),
    );

    const finished = await finishStream(deps, { turnId, ending: "complete" });

    expect(finished).toEqual({
      sessions: [
        { sessionId: "both-sent", textCovered: true, mediaSent: [0, 1] },
        { sessionId: "second-sent", textCovered: true, mediaSent: [1] },
        { sessionId: "cut-short", textCovered: false, mediaSent: [0] },
      ],
    });
    expect(deliveryRouter.closeStream).toHaveBeenCalledWith(turn.executionKey, { kind: "finish" });
    expect(JSON.stringify(finished)).not.toContain("generated/");
  });

  it("leaves text uncovered when the stored reply came from a stream replay the stream never showed", async () => {
    const { deps, deliveryRouter, turnId } = await setup([
      {
        frames: [say("The recovered answer.")],
        stopReason: "end_turn",
        emitted: { text: "The partial", toolUseIds: [] },
      },
    ]);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], 1, 0)], 1, 0),
    );

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      sessions: [{ sessionId: "s1", textCovered: false, mediaSent: [] }],
    });
  });

  it("leaves text uncovered when the degraded reply took the degraded iteration's output back", async () => {
    const { deps, deliveryRouter, turnId } = await setup([
      TOOL_ROUND,
      { frames: [say("I won't")], stopReason: "refusal", partial: "refusal" },
    ]);
    await tx((trx) => store.setIterationApology(trx, { turnId, iteration: 2, apology: "Sorry." }));
    // The retraction and the apology, both taken.
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], 2, 2)], 2, 2),
    );

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      sessions: [{ sessionId: "s1", textCovered: false, mediaSent: [] }],
    });
  });

  it.each([{ prose: true }, { prose: false }])(
    "leaves text uncovered after a stuck loop whose provider repeats the call id (prose $prose)",
    async ({ prose }) => {
      const tools = new ToolRegistry();
      tools.register(
        defineTool({
          retry: "safe",
          requires: "any_turn",
          name: "search",
          description: "a read-only search",
          schema: z.object({ q: z.string() }),
          parallelSafe: true,
          sideEffectful: false,
          handler: async () => ok("results"),
        }),
      );
      const script = [1, 2, 3].map(
        (n): ScriptStep => ({
          frames: [
            ...(prose ? [say(`Searching ${n}.`)] : []),
            { type: "tool_start", id: "call_0", name: "search", input: { q: "a" } },
          ],
          stopReason: "tool_use",
          results: ["results"],
          ...(n === 3 && { close: "stuck_loop" as const }),
        }),
      );
      const { deps, deliveryRouter, turnId } = await setup(script, { tools });
      await tx((trx) =>
        store.setIterationApology(trx, { turnId, iteration: 3, apology: "Sorry." }),
      );
      vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
        closed([covered("s1", [], 3, 1)], 3, 1),
      );

      expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
        sessions: [{ sessionId: "s1", textCovered: false, mediaSent: [] }],
      });
    },
  );

  const DEGRADED_QUIETLY: ReadonlyArray<ScriptStep> = [
    TOOL_ROUND,
    { frames: [], stopReason: "refusal", partial: "refusal" },
  ];
  const TRUNCATED: ReadonlyArray<ScriptStep> = [
    { frames: [say("A long answ")], stopReason: "max_tokens", verdict: { kind: "truncated" } },
  ];

  it.each([
    {
      name: "a degraded reply with nothing to take back, its apology taken",
      script: DEGRADED_QUIETLY,
      iterations: 2,
      appends: 1,
      covers: true,
    },
    {
      name: "a degraded reply whose apology the key never appended",
      script: DEGRADED_QUIETLY,
      iterations: 2,
      appends: 0,
      covers: false,
    },
    {
      name: "a reply cut at the output cap, its notice taken",
      script: TRUNCATED,
      iterations: 1,
      appends: 1,
      covers: true,
    },
    {
      name: "a reply cut at the output cap, its notice never appended",
      script: TRUNCATED,
      iterations: 1,
      appends: 0,
      covers: false,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    script: ReadonlyArray<ScriptStep>;
    iterations: number;
    appends: number;
    covers: boolean;
  }>)("covers the text of $name: $covers", async ({ script, iterations, appends, covers }) => {
    const { deps, deliveryRouter, turnId } = await setup(script);
    const last = expectDefined(
      (await tx((trx) => store.listTurnIterations(trx, turnId))).at(-1),
      "last iteration",
    ).iteration;
    await match(last)
      .with({ status: "degraded" }, ({ iteration }) =>
        tx((trx) => store.setIterationApology(trx, { turnId, iteration, apology: "Sorry." })),
      )
      .with(
        { status: P.union("open", "awaiting_tools", "completed", "interrupted", "failed") },
        async () => {},
      )
      .exhaustive();
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], iterations, appends)], iterations, appends),
    );

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      sessions: [{ sessionId: "s1", textCovered: covers, mediaSent: [] }],
    });
  });

  it("leaves a handle that took the notice but not its append uncovered", async () => {
    const { deps, deliveryRouter, turnId } = await setup(TRUNCATED);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], 1, 0)], 1, 1),
    );

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      sessions: [{ sessionId: "s1", textCovered: false, mediaSent: [] }],
    });
  });

  it.each([
    {
      name: "the final iteration never sealed",
      stream: closed([{ ...covered("s1", [], 1, 0) }], 1, 0),
    },
    {
      name: "the final iteration sealed but shown on another handle only",
      stream: closed(
        [
          {
            ...covered("s1", [], 2, 0),
            iterations: [
              { iteration: 1, lease: 1, shows: true, complete: true, tookBack: false },
              { iteration: 2, lease: 1, shows: false, complete: true, tookBack: false },
            ],
          },
        ],
        2,
        0,
      ),
    },
  ])("leaves a handle uncovered when $name", async ({ stream }) => {
    const { deps, deliveryRouter, turnId } = await setup([TOOL_ROUND, REPLY]);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(stream);

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      sessions: [{ sessionId: "s1", textCovered: false, mediaSent: [] }],
    });
  });

  it("covers an ordinary reply its handle showed and sealed", async () => {
    const { deps, deliveryRouter, turnId } = await setup([TOOL_ROUND, REPLY]);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], 2, 0)], 2, 0),
    );

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({
      sessions: [{ sessionId: "s1", textCovered: true, mediaSent: [] }],
    });
  });

  it.each([
    ["stopped", "Stopped to read your new message."],
    ["failed", "This reply stopped before it finished."],
  ] as const)("aborts the handles on %s with fixed copy and reports none", async (ending, copy) => {
    const { deps, deliveryRouter, turnId, turn } = await setup([REPLY]);
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], 1, 0)], 1, 0),
    );

    expect(await finishStream(deps, { turnId, ending })).toEqual({ sessions: [] });
    expect(deliveryRouter.closeStream).toHaveBeenCalledWith(turn.executionKey, {
      kind: "abort",
      error: copy,
    });
  });

  it("reports none for a turn that failed before its stream closed", async () => {
    const { deps, deliveryRouter, turnId, turn, prep } = await setup([REPLY]);
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
        turn.executionKey,
        "internal",
      ),
    );
    vi.mocked(deliveryRouter.closeStream).mockResolvedValue(
      closed([covered("s1", [], 1, 0)], 1, 0),
    );

    expect(await finishStream(deps, { turnId, ending: "complete" })).toEqual({ sessions: [] });
    expect(deliveryRouter.closeStream).toHaveBeenCalledOnce();
  });
});
