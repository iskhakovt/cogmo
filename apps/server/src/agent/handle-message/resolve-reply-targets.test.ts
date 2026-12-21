import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { endedTurn } from "../../test/turn-ending.js";
import { DrizzleAgentStore } from "../store/index.js";
import { type ResolveReplyTargetsDeps, resolveReplyTargets } from "./resolve-reply-targets.js";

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

const ROUTER_TARGETS = [
  { sessionId: "speaks", voice: true, batch: true },
  { sessionId: "text-only", voice: false, batch: false },
];

/** An ended scheduled turn, its frozen voice mode set to `voiceMode`, and a router resolving {@link ROUTER_TARGETS}. */
async function setup(voiceMode: boolean) {
  const ended = await endedTurn(db, tx, [
    { frames: [{ type: "text_delta", text: "Done." }], stopReason: "end_turn" },
  ]);
  const deliveryRouter = mockDeliveryRouter();
  vi.mocked(deliveryRouter.resolveReplyTargets).mockResolvedValue(ROUTER_TARGETS);
  const deps: ResolveReplyTargetsDeps = {
    runInTx: tx,
    agentStore: {
      getTurn: (trx, id) => store.getTurn(trx, id),
      getConversation: (trx, id) => store.getConversation(trx, id),
      getTurnInputs: async (trx, id) => {
        const inputs = await store.getTurnInputs(trx, id);
        return inputs === undefined ? undefined : { ...inputs, voiceMode };
      },
    },
    deliveryRouter,
  };
  return { ...ended, deps, deliveryRouter };
}

describe("resolveReplyTargets", () => {
  it.each([
    [false, [["text"], ["text"]]],
    [true, [["text", "voice"], ["text"]]],
  ] as const)(
    "resolves the turn's routing, with voice mode %s, to each session's parts and batch capability",
    async (voiceMode, parts) => {
      const { deps, deliveryRouter, prep, turnId } = await setup(voiceMode);

      const resolved = await resolveReplyTargets(deps, { turnId });

      expect(deliveryRouter.resolveReplyTargets).toHaveBeenCalledWith({
        conversationId: prep.conversationId,
        isPrivate: expect.any(Boolean),
        routing: { kind: "broadcast" },
      });
      expect(resolved).toEqual({
        targets: [
          { sessionId: "speaks", parts: parts[0], batch: true },
          { sessionId: "text-only", parts: parts[1], batch: false },
        ],
      });
    },
  );
});
