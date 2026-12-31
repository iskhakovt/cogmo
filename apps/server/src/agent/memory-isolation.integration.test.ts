/**
 * Memory isolation against a real Hindsight: facts retained by both of
 * cogmo's writers, consolidated by the server and read back through the
 * service. The expected views come from `test/memory-policy.ts`.
 */

import { randomUUID } from "node:crypto";
import * as R from "remeda";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { HindsightMemoryProvider } from "../memory/hindsight.js";
import { observationTags } from "../test/hindsight-model.js";
import { mayRead, type PolicyClass, type Reader } from "../test/memory-policy.js";
import { type MockHindsight, type StoredRow, startMockHindsight } from "../test/mock-hindsight.js";
import { drainItem, observerItem, type WrittenFact } from "../test/written-facts.js";
import { MemoryNetworkSchema, MemoryTrustSchema } from "./evolution/memory-extraction-schema.js";
import { createService, type Service } from "./service.js";

const CLASSES: ReadonlyArray<PolicyClass> = [
  { name: "open", restricted: false },
  { name: "sealed", restricted: true },
];
const NETWORKS = MemoryNetworkSchema.options;
const TRUSTS = MemoryTrustSchema.options;
const COMPARTMENTS = ["personal", "work", "health"];
const WRITERS = ["live_retain", "skill", "observer"] as const;

/**
 * The facts of one world: every class through each writer, with every trust
 * and network. A world's `sealedWord` is only in the restricted class's facts.
 */
function world(
  sealedWord: string,
): ReadonlyArray<WrittenFact & { writer: (typeof WRITERS)[number] }> {
  return [null, "open", "sealed"].flatMap((profileClass, c) =>
    WRITERS.flatMap((writer, w) =>
      R.range(0, NETWORKS.length).map((i) => {
        const id = `${profileClass}-${writer}-${i}`;
        const trust = TRUSTS[i % TRUSTS.length] ?? "any";
        const detail = profileClass === "sealed" ? sealedWord : "routine";
        return {
          id,
          // One sentence: the mock model extracts a fact per sentence.
          text: `The user has a weekend ${detail} at work and for health with code ${c}${w}${i}`,
          network: NETWORKS[i] ?? "world",
          compartment: COMPARTMENTS[i % COMPARTMENTS.length] ?? "personal",
          trust,
          profileClass,
          writer,
        };
      }),
    ),
  );
}

const WORLD_A = world("sailing");
const WORLD_B = world("pottery");
const QUERY = "the user's weekend at work and for health";

const EVERYTHING = { compartments: COMPARTMENTS, trust: [...TRUSTS] };
const READERS: ReadonlyArray<Reader & { reader: string }> = [
  { reader: "no class, no scope", scope: null, speakerClass: null },
  { reader: "an open class, no scope", scope: null, speakerClass: "open" },
  { reader: "no class, a full scope", scope: EVERYTHING, speakerClass: null },
  {
    reader: "no class, a scope of one compartment and one trust",
    scope: { compartments: ["personal"], trust: ["first-party"] },
    speakerClass: null,
  },
  {
    reader: "a scope that names the open class",
    scope: { ...EVERYTHING, profileClasses: ["open"] },
    speakerClass: null,
  },
  { reader: "the restricted class", scope: null, speakerClass: "sealed" },
  {
    reader: "a scope granted the restricted class",
    scope: { ...EVERYTHING, profileClasses: ["sealed"] },
    speakerClass: null,
  },
];

let hindsight: MockHindsight;
let memory: HindsightMemoryProvider;
const banks = { a: `world-a-${randomUUID()}`, b: `world-b-${randomUUID()}` };
let stored: ReadonlyArray<StoredRow>;

async function retainWorld(bankId: string, facts: typeof WORLD_A): Promise<void> {
  const drained = facts.flatMap((f) => (f.writer === "observer" ? [] : [drainItem(f, f.writer)]));
  await memory.retainBatch(bankId, drained);
  // The Observer retains a turn at a time.
  for (const fact of facts.filter((f) => f.writer === "observer")) {
    await memory.retainBatch(bankId, [await observerItem(fact)]);
  }
}

beforeAll(async () => {
  hindsight = await startMockHindsight();
  memory = new HindsightMemoryProvider(hindsight.url, { apiKey: hindsight.apiKey });
  await Promise.all([retainWorld(banks.a, WORLD_A), retainWorld(banks.b, WORLD_B)]);
  [stored] = await Promise.all([
    hindsight.settledRows(banks.a, WORLD_A.length),
    hindsight.settledRows(banks.b, WORLD_B.length),
  ]);
});

afterAll(() => hindsight?.stop());

/** The retained sentence a row holds; the mock model's other rows quote its prompt. */
function sentence(text: string): string | undefined {
  return text.match(/The user has .* with code \d+/)?.[0];
}

/** What a reader recalls from a bank: each retained sentence it sees, by kind of row, sorted. */
async function view(bankId: string, reader: Reader): Promise<string[]> {
  const service = createService(
    memory,
    bankId,
    reader.scope,
    reader.speakerClass,
    CLASSES.filter((c) => c.restricted).map((c) => c.name),
    mock<Service["files"]>(),
    mock<Service["coreMemory"]>(),
    async () => {
      throw new Error("no staging here");
    },
  );
  const { memories } = await service.memory.recall(QUERY, { maxTokens: 50_000 });
  return memories
    .map((m) => ({ kind: m.type === "observation" ? m.type : "fact", text: sentence(m.content) }))
    .filter((m) => m.text !== undefined)
    .map((m) => `${m.kind}: ${m.text}`)
    .sort();
}

/** What the policy lets a reader recall: each allowed fact, and its observation. */
function expected(reader: Reader, facts: typeof WORLD_A): string[] {
  return facts
    .filter((f) => mayRead(reader, f, CLASSES))
    .flatMap((f) => [`fact: ${f.text}`, `observation: ${f.text}`])
    .sort();
}

describe("a bank both writers filled", () => {
  it("holds observations with exactly the tags of every fact they came from", () => {
    const byId = new Map(stored.map((r) => [r.id, r]));
    const observations = stored.filter((r) => r.fact_type === "observation");
    expect(new Set(R.map(observations, (r) => sentence(r.text ?? "")))).toEqual(
      new Set([...WORLD_A.map((f) => f.text), undefined]),
    );
    for (const row of observations) {
      const sources = (row.source_memory_ids ?? []).map((id) => byId.get(id));
      expect(sources).not.toHaveLength(0);
      for (const source of sources) {
        expect(observationTags(source?.tags ?? [], "combined")).toEqual([
          expect.toSatisfy((tags: string[]) =>
            R.isDeepEqual(tags.toSorted(), (row.tags ?? []).toSorted()),
          ),
        ]);
      }
    }
  });

  it.each(READERS)("gives $reader exactly what the policy allows", async (reader) => {
    expect(await view(banks.a, reader)).toEqual(expected(reader, WORLD_A));
  });

  it.each(
    READERS.filter(
      (r) => !WORLD_A.some((f) => f.profileClass === "sealed" && mayRead(r, f, CLASSES)),
    ),
  )("looks the same to $reader whatever the restricted class said", async (reader) => {
    expect(await view(banks.b, reader)).toEqual(await view(banks.a, reader));
  });

  it("looks different to the restricted class once it says something else", async () => {
    const reader = { scope: null, speakerClass: "sealed" };
    expect(await view(banks.b, reader)).not.toEqual(await view(banks.a, reader));
  });
});
