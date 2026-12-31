import { describe, expect, it } from "vitest";
import { DecisionSchema, decide, decisionOn, parseOrigin } from "./decisions.js";

const NOW = new Date("2026-07-01T00:00:00Z");

describe("decisionOn", () => {
  const doc = { id: "d", digest: "as reviewed" };
  const other = { id: "other", digest: "x" };

  it("is the last one made on the document", () => {
    const decisions = [
      decide([doc], "origin:unclassed", NOW),
      decide([doc, other], null, NOW),
      decide([other], "origin:unclassed", NOW),
    ];
    expect(decisionOn(doc, decisions)).toEqual({ kind: "withheld" });
    expect(decisionOn(doc, decisions.slice(0, 1))).toEqual({
      kind: "origin",
      origin: "origin:unclassed",
    });
    expect(decisionOn(doc, decisions.slice(2))).toEqual({ kind: "none" });
  });

  it("is outdated once the document isn't what the last one was made on", () => {
    const changed = { ...doc, digest: "changed" };
    const first = decide([doc], "origin:unclassed", NOW);
    expect(decisionOn(changed, [first])).toEqual({ kind: "outdated" });
    expect(decisionOn(doc, [first, decide([changed], null, NOW)])).toEqual({ kind: "outdated" });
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
