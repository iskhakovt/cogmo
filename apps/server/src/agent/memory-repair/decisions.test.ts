import { describe, expect, it } from "vitest";
import { DecisionSchema, decide, decisionOn, parseOrigin } from "./decisions.js";
import type { ReviewedDocument } from "./review.js";

const NOW = new Date("2026-07-01T00:00:00Z");

function document(id: string, factIds: ReadonlyArray<string>): ReviewedDocument {
  return {
    id,
    facts: factIds.map((factId) => ({
      id: factId,
      documentId: id,
      kind: "world",
      text: "",
      tags: [],
      source: null,
      mentionedAt: null,
      occurredStart: null,
      occurredEnd: null,
      consolidation: "done",
    })),
    origins: [],
    problem: "no_origin",
    source: "",
    speakers: [],
    createdAt: null,
    beforeClasses: false,
  };
}

describe("decisionOn", () => {
  const doc = document("d", ["f1", "f2"]);

  it("is the last one made on the document", () => {
    const decisions = [
      decide([doc], "origin:unclassed", NOW),
      decide([doc, document("other", [])], null, NOW),
      decide([document("other", [])], "origin:unclassed", NOW),
    ];
    expect(decisionOn(doc, decisions)).toEqual({ kind: "withheld" });
    expect(decisionOn(doc, decisions.slice(0, 1))).toEqual({
      kind: "origin",
      origin: "origin:unclassed",
    });
  });

  it("holds for the facts it was made on, in any order, and no others", () => {
    const decisions = [decide([doc], "origin:unclassed", NOW)];
    expect(decisionOn(document("d", ["f2", "f1"]), decisions).kind).toBe("origin");
    expect(decisionOn(document("d", ["f1", "f3"]), decisions)).toEqual({ kind: "none" });
  });

  it("survives being saved", () => {
    const decision = decide([doc], null, NOW);
    expect(DecisionSchema.parse(JSON.parse(JSON.stringify(decision)))).toEqual(decision);
  });
});

describe("parseOrigin", () => {
  it.each([
    ["unclassed", { origin: "origin:unclassed" }],
    ["class:open", { origin: "profile_class:open" }],
    ["class:unclassed", { origin: "profile_class:unclassed" }],
    ["withhold", { origin: null }],
    ["class:", null],
    ["open", null],
    ["profile_class:open", null],
  ])("reads %s", (given, origin) => {
    expect(parseOrigin(given)).toEqual(origin);
  });
});
