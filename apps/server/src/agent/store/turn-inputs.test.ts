import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import type { FrozenTurnInputsValue } from "./schema.js";
import { DrizzleTurnInputStore } from "./turn-inputs.js";
import { DrizzleTurnStore } from "./turns.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTurnInputStore();
const turnStore = new DrizzleTurnStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function openTurnId(): Promise<string> {
  const conv = await seedConversation(tx);
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId: conv.conversationId,
      content: "prompt",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  const inboundId = expectDefined(row, "inbound row").id;
  const turn = await tx(async (trx) =>
    turnStore.admitTurn(
      trx,
      expectDefined(await turnStore.lockConversationForTurn(trx, conv.conversationId)),
      {
        executionKey: `turn-${randomUUID()}`,
        batchSource: "scheduled",
        inboundIds: [inboundId],
        deferredIds: [],
        probedCooldownEpoch: null,
      },
    ),
  );
  return turn.id;
}

function inputs(model: string): FrozenTurnInputsValue {
  return {
    snapshot: { profileId: randomUUID(), model, summarizationModel: "summarizer" },
    toolTable: '[{"name":"web_search"}]',
    voiceMode: false,
    coreMemoryScope: { kind: "classed", profileClass: "work", restricted: true },
    limits: {
      contextWindow: 200_000,
      maxOutputTokens: 8_000,
      contextWindowSource: "litellm",
      maxOutputTokensSource: "db",
      attachments: { requestBytes: 32_000_000, images: 100 },
      compaction: {
        clearToolResults: { triggerTokens: 100_000, keep: 5, clearAtLeastTokens: 10_000 },
        summarizeAboveTokens: 150_000,
        truncateAboveTokens: 180_000,
        skipCountingBelowTokens: 50_000,
      },
    },
    lastTokens: { inputTokens: 1_000, outputTokens: 200 },
    pins: {
      compactionCutoff: null,
      attachmentCutoff: randomUUID(),
      prompt: { kind: "epoch", snapshotId: randomUUID() },
      viewRewrite: null,
    },
  };
}

describe("DrizzleTurnInputStore", () => {
  it("stores a turn's inputs once: a second freeze returns the first", async () => {
    const turnId = await openTurnId();
    const first = inputs("model-1");

    const stored = await tx((trx) => store.insertOrRecoverTurnInputs(trx, turnId, first));
    const replay = await tx((trx) =>
      store.insertOrRecoverTurnInputs(trx, turnId, inputs("model-2")),
    );

    expect(stored).toEqual(first);
    expect(replay).toEqual(first);
    expect(await tx((trx) => store.getTurnInputs(trx, turnId))).toEqual(first);
    expect(await tx((trx) => store.getTurnInputs(trx, randomUUID()))).toBeUndefined();
  });

  it("stores a system prompt of the turn's own", async () => {
    const turnId = await openTurnId();
    const base = inputs("model-1");
    const frozen: FrozenTurnInputsValue = {
      ...base,
      pins: { ...base.pins, prompt: { kind: "own", rendered: "a stage's prompt" } },
    };

    await tx((trx) => store.insertOrRecoverTurnInputs(trx, turnId, frozen));

    expect(await tx((trx) => store.getTurnInputs(trx, turnId))).toEqual(frozen);
  });

  it("stores a previous reply with no input count", async () => {
    const turnId = await openTurnId();
    const frozen = { ...inputs("model-1"), lastTokens: { inputTokens: null, outputTokens: 200 } };

    await tx((trx) => store.insertOrRecoverTurnInputs(trx, turnId, frozen));

    expect(await tx((trx) => store.getTurnInputs(trx, turnId))).toEqual(frozen);
  });

  it.each([
    { name: "with a summary", viewRewrite: { summary: "the span, summarized" } },
    { name: "without a summary", viewRewrite: { summary: null } },
  ])("stores a view rewrite $name", async ({ viewRewrite }) => {
    const turnId = await openTurnId();
    const value = inputs("model-1");
    const rewrite = { ...viewRewrite, keptFromMessageId: randomUUID() };

    await tx((trx) =>
      store.insertOrRecoverTurnInputs(trx, turnId, {
        ...value,
        pins: { ...value.pins, viewRewrite: rewrite },
      }),
    );

    expect((await tx((trx) => store.getTurnInputs(trx, turnId)))?.pins.viewRewrite).toEqual(
      rewrite,
    );
  });

  it("refuses inputs for a turn that doesn't exist", async () => {
    const error = await tx((trx) =>
      store.insertOrRecoverTurnInputs(trx, randomUUID(), inputs("model-1")),
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expectPgError(error, "23503", "turn_inputs_turn_id_turns_id_fk");
  });

  it("refuses inputs that aren't the frozen shape, at the store boundary and on read", async () => {
    const turnId = await openTurnId();
    const { pins: _, ...withoutPins } = inputs("model-1");

    await expect(
      tx((trx) =>
        store.insertOrRecoverTurnInputs(
          trx,
          turnId,
          // Deliberately malformed: what the column's schema exists to refuse.
          withoutPins as unknown as FrozenTurnInputsValue,
        ),
      ),
    ).rejects.toThrow(/pins/);
    await db.execute(
      sql`INSERT INTO turn_inputs (turn_id, inputs) VALUES (${turnId}, ${JSON.stringify(withoutPins)}::jsonb)`,
    );
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).rejects.toThrow(/pins/);
  });
});
