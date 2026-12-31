import { describe, expect, it } from "vitest";
import { memoryLabels, originTag, UNCLASSED_ORIGIN } from "./memory-tags.js";

const LABELS = { network: "world", compartment: "work", trust: "any" } as const;

describe("memoryLabels", () => {
  it("tags a classed fact with its class and asks for observations that carry every tag", () => {
    expect(memoryLabels(LABELS, "general")).toEqual({
      tags: ["network:world", "compartment:work", "trust:any", "profile_class:general"],
      observationScopes: "combined",
    });
  });

  it("tags a fact from a profile without a class as unclassed", () => {
    expect(memoryLabels(LABELS, null).tags).toEqual([
      "network:world",
      "compartment:work",
      "trust:any",
      "origin:unclassed",
    ]);
  });

  it("keeps the unclassed origin apart from a class of the same name", () => {
    expect(originTag("unclassed")).not.toBe(UNCLASSED_ORIGIN);
    expect(originTag(UNCLASSED_ORIGIN)).not.toBe(UNCLASSED_ORIGIN);
  });
});
