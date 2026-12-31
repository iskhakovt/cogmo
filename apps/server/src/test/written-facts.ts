/** One fact as each of the two memory writers retains it. */

import { vi } from "vitest";
import { buildRetainItems } from "../agent/evolution/drain-pending-memories.js";
import type { ClassifiedMemory } from "../agent/evolution/memory-extraction-schema.js";
import { retainTurnMemories } from "../agent/evolution/observation/retain-turn-memories.js";
import { originOf } from "../agent/memory-tags.js";
import type { TurnObservation } from "../agent/store/index.js";
import type { PendingMemorySource } from "../agent/store/pending-memories.js";
import type { RetainBatchItem } from "../memory/provider.js";
import { expectDefined } from "./assertions.js";
import { mockAgentStore } from "./factories.js";

export interface WrittenFact extends ClassifiedMemory {
  /** Unique; names the fact's Hindsight document. */
  id: string;
  text: string;
  /** The class of the profile whose turn it comes from. */
  profileClass: string | null;
}

/** The drain's item for a staged fact. */
export function drainItem(fact: WrittenFact, source: PendingMemorySource): RetainBatchItem {
  const { id, text, profileClass, network, compartment, trust } = fact;
  const items = buildRetainItems([
    {
      id,
      content: text,
      context: null,
      source,
      origin: originOf(profileClass),
      skillName: source === "skill" ? "notes" : null,
      tags: { network, compartment, trust },
    },
  ]);
  return expectDefined(items[0], "the drain's item");
}

/** The Observer's item for a fact it extracted from a turn. */
export async function observerItem(fact: WrittenFact): Promise<RetainBatchItem> {
  const { id, text, profileClass, network, compartment, trust } = fact;
  const row: TurnObservation = {
    status: "extracted",
    attempts: 0,
    extraction: {
      phase: "memories",
      runId: "run",
      profileId: "profile",
      seesUserRules: true,
      items: [{ fact: text, network, compartment, trust, evidence: text }],
      dropped: { noEvidence: 0 },
    },
  };
  const retainBatch = vi.fn((_bankId: string, _items: RetainBatchItem[]) => Promise.resolve());
  const result = await retainTurnMemories(
    {
      runInTx: (cb) => cb({ __mockTx: true } as never),
      store: mockAgentStore({
        getTurnObservation: vi.fn().mockResolvedValue(row),
        getMemoryRules: vi.fn().mockResolvedValue([]),
        listTurnMessages: vi
          .fn()
          .mockResolvedValue([
            { id, role: "user", content: text, cursor: id, origin: originOf(profileClass) },
          ]),
        getMessageCreatedAt: vi.fn().mockResolvedValue(new Date("2026-02-03T10:00:00Z")),
        transitionExtractedTurn: vi.fn().mockResolvedValue({ kind: "transitioned" }),
      }),
      memory: { retainBatch },
    },
    {
      turn: {
        observationId: "observation",
        cursor: id,
        status: "extracted",
        firstMessageId: "message",
        attempts: 0,
      },
      fire: { conversationId: "conversation", userId: "user", profileId: "p", seesUserRules: true },
    },
  );
  if (result.isErr()) throw new Error(`the Observer retained nothing: ${result.error.kind}`);
  const [, items] = expectDefined(retainBatch.mock.calls[0], "the Observer's retain");
  return expectDefined(items[0], "the Observer's item");
}
