import * as R from "remeda";
import { describe, expect, it } from "vitest";
import type { BankContents, BankFact } from "../../memory/memory-bank.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { relabelledTags } from "../../test/fake-memory-bank.js";
import { passesFilter } from "../../test/hindsight-model.js";
import { originFilter } from "../memory-access.js";
import { decide } from "./decisions.js";
import { originsOf } from "./origins.js";
import { planRepair } from "./plan-repair.js";
import { reviewDocuments } from "./review.js";

const CLASSES = [
  { name: "open", restricted: false, createdAt: "2026-03-01T00:00:00.000Z" },
  { name: "sealed", restricted: true, createdAt: "2026-04-01T00:00:00.000Z" },
];
const SEALED = "profile_class:sealed";
const ORIGINS = ["origin:unclassed", "profile_class:open", SEALED, "profile_class:gone"];
const SUBSETS = R.range(0, 1 << ORIGINS.length).map((mask) =>
  ORIGINS.filter((_, i) => (mask & (1 << i)) !== 0),
);
const TARGETS = [null, "origin:unclassed", "profile_class:open", SEALED];

function bankOf(document: string[], facts: ReadonlyArray<string[]>): BankContents {
  return {
    documents: [
      {
        id: "d",
        tags: ["network:world", ...document],
        observationScopes: "per_tag",
        contentHash: null,
        createdAt: null,
      },
    ],
    facts: facts.map(
      (tags, i): BankFact => ({
        id: `fact-${i}`,
        documentId: "d",
        kind: "world",
        text: "a fact",
        context: null,
        tags: ["network:world", ...tags],
        metadata: {},
        entities: null,
        mentionedAt: null,
        occurredStart: null,
        occurredEnd: null,
        consolidation: "done",
      }),
    ),
    observations: [],
  };
}

describe("planRepair", () => {
  // Every document of two facts, each with any origins, given every target.
  it("gives each fact the target alone, and shows none to anyone on the way", () => {
    // The insider is cleared for every live origin.
    const filter = originFilter({ scope: null, speakerClass: "sealed" }, CLASSES);
    const reads = (tags: ReadonlyArray<string>) => passesFilter({ tagGroups: filter }, tags);
    expect(ORIGINS.slice(0, 3).every((o) => reads([o]))).toBe(true);
    const wrong: string[] = [];
    for (const document of SUBSETS) {
      for (const [a, b] of SUBSETS.flatMap((x) => SUBSETS.map((y) => [x, y] as const))) {
        const bank = bankOf(document, [a, b]);
        const reviewed = reviewDocuments({ ...bank, classes: CLASSES, speakers: {} }, []);
        for (const target of TARGETS) {
          const plan = planRepair({
            audited: {
              version: 1,
              userId: "u",
              takenAt: "",
              classes: CLASSES,
              speakers: {},
              ...bank,
            },
            current: bank,
            classes: CLASSES,
            decisions: [decide(reviewed, target, new Date())],
          });
          const steps = expectOk(plan).relabel[0]?.steps ?? [];
          for (const { tags } of bank.facts) {
            let [doc, fact] = [expectDefined(bank.documents[0], "document").tags, tags];
            const [, ...early] = steps;
            const shown = steps.map((next) => {
              fact = relabelledTags(fact, doc, next);
              doc = next;
              return reads(fact);
            });
            const isTarget = R.isDeepEqual([...originsOf(fact)], target === null ? [] : [target]);
            if (!isTarget || shown.slice(0, early.length).includes(true)) {
              wrong.push(JSON.stringify({ document, a, b, target }));
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
