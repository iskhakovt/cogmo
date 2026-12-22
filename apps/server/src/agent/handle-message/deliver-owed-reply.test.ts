import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import {
  fakeReplyDeliveries,
  mockAttachmentStore,
  mockDeliveryRouter,
  mockVoiceBundle,
} from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn, type ScriptStep } from "../../test/turn-ending.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import type { TtsProvider } from "../../voice/types.js";
import { DrizzleAgentStore } from "../store/index.js";
import { ToolRegistry } from "../tools.js";
import { type DeliverOwedReplyDeps, deliverOwedReply } from "./deliver-owed-reply.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
import type { ReplyTargetParts } from "./reply-deliveries.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const transport = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const IMAGE = "generated/first.png";

function imageTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register({
    retry: "safe",
    requires: "any_turn",
    name: "generate_image",
    description: "Generates an image.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ok(JSON.stringify({ path: IMAGE, mediaType: "image/png" })),
  });
  return tools;
}

const IMAGE_ROUND: ScriptStep = {
  frames: [{ type: "tool_start", id: "img0", name: "generate_image", input: {} }],
  stopReason: "tool_use",
  results: [JSON.stringify({ path: IMAGE, mediaType: "image/png" })],
};

function says(text: string): ScriptStep {
  return { frames: [{ type: "text_delta", text }], stopReason: "end_turn" };
}

/** A turn ended over `script` and completed for `targets`, with the deps its deliveries run on. */
async function completed(
  script: ReadonlyArray<ScriptStep>,
  targets: ReadonlyArray<ReplyTargetParts>,
) {
  const ended = await endedTurn(db, tx, script, { tools: imageTools() });
  const deliveries = fakeReplyDeliveries();
  const persistDeps: PersistTurnRowsDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: {
      listRejectedAttachmentOriginals: (trx, ids) =>
        transport.listRejectedAttachmentOriginals(trx, ids),
      insertReplyDeliveries: deliveries.store.insertReplyDeliveries,
    },
    attachmentReader: ended.prep.deps.attachmentReader,
    owedEvents: mock<PersistTurnRowsDeps["owedEvents"]>(),
    stageRuns: mock<PersistTurnRowsDeps["stageRuns"]>(),
    relay: mock<PersistTurnRowsDeps["relay"]>(),
  };
  const persisted = await persistTurnRows(persistDeps, {
    turnId: ended.turnId,
    targets,
    streamed: [],
  });
  assertKind(persisted, "persisted");
  const deliveryRouter = mockDeliveryRouter();
  const deps: DeliverOwedReplyDeps = {
    runInTx: tx,
    agentStore: store,
    transportStore: { ...deliveries.store, getVoiceMaxReplyChars: async () => null },
    attachments: mockAttachmentStore(),
    deliveryRouter,
  };
  return {
    ...ended,
    deps,
    rows: deliveries.rows,
    sent: vi.mocked(deliveryRouter.sendToSession),
  };
}

const TEXT_TARGET: ReplyTargetParts = { sessionId: "session-1", parts: ["text"], batch: true };

describe("deliverOwedReply", () => {
  it("sends the reply the turn's rows hold, with the media its stream didn't send", async () => {
    const turn = await completed([IMAGE_ROUND, says("here it is")], [TEXT_TARGET]);
    const row = expectDefined(turn.rows[0], "delivery row");

    const outcome = await deliverOwedReply(turn.deps, {
      deliveryId: row.id,
      conversationId: turn.prep.conversationId,
      turnId: turn.turnId,
      streams: [],
    });

    expect(expectOk(outcome)).toEqual({ kind: "delivered" });
    const [sessionId, outbound] = expectDefined(turn.sent.mock.calls[0], "send");
    expect(sessionId).toBe("session-1");
    expect(outbound).toMatchObject({
      kind: "text",
      content: turn.result.text,
      images: [{ path: IMAGE, mediaType: "image/png" }],
    });
    expect(turn.result.text).toBe("here it is");
  });

  it("sends a covered session only the media its stream didn't send", async () => {
    const turn = await completed([IMAGE_ROUND, says("here it is")], [TEXT_TARGET]);
    const row = expectDefined(turn.rows[0], "delivery row");

    await deliverOwedReply(turn.deps, {
      deliveryId: row.id,
      conversationId: turn.prep.conversationId,
      turnId: turn.turnId,
      streams: [{ sessionId: "session-1", textCovered: true, mediaSent: [] }],
    });

    expect(expectDefined(turn.sent.mock.calls[0], "send")[1]).toMatchObject({
      kind: "text",
      content: "",
      images: [{ path: IMAGE }],
    });
  });

  it("synthesizes the reply's voice part with the resolver's bundle", async () => {
    const tts = mock<TtsProvider>();
    tts.tts.mockResolvedValue({ audio: Buffer.from([1]), mediaType: "audio/ogg" });
    const turn = await completed(
      [says("hello there")],
      [{ sessionId: "session-1", parts: ["text", "voice"], batch: true }],
    );
    const voiceRow = expectDefined(
      turn.rows.find((row) => row.part === "voice"),
      "voice row",
    );

    await deliverOwedReply(
      { ...turn.deps, voiceResolver: async () => mockVoiceBundle({ tts }) },
      {
        deliveryId: voiceRow.id,
        conversationId: turn.prep.conversationId,
        turnId: turn.turnId,
        streams: [],
      },
    );

    expect(tts.tts).toHaveBeenCalledWith(expect.objectContaining({ text: "hello there" }));
    expect(expectDefined(turn.sent.mock.calls[0], "send")[1]).toMatchObject({ kind: "voice" });
  });

  it("throws for a turn with no persisted reply", async () => {
    const ended = await endedTurn(db, tx, [says("unpersisted")]);
    const deliveries = fakeReplyDeliveries();

    await expect(
      deliverOwedReply(
        {
          runInTx: tx,
          agentStore: store,
          transportStore: { ...deliveries.store, getVoiceMaxReplyChars: async () => null },
          attachments: mockAttachmentStore(),
          deliveryRouter: mockDeliveryRouter(),
        },
        {
          deliveryId: "delivery-1",
          conversationId: ended.prep.conversationId,
          turnId: ended.turnId,
          streams: [],
        },
      ),
    ).rejects.toThrow("has no persisted reply");
  });
});
