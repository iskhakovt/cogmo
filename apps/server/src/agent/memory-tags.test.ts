import { describe, expect, it } from "vitest";
import {
  memoryLabels,
  originOf,
  originTag,
  speakerOrigin,
  UNCLASSED_ORIGIN,
} from "./memory-tags.js";

const LABELS = { network: "world", compartment: "work", trust: "any" } as const;

describe("speakerOrigin", () => {
  it.each([
    { whose: "the user's", userId: "user-1", profileClass: "open", kind: "class" },
    {
      whose: "the user's, without a class",
      userId: "user-1",
      profileClass: null,
      kind: "unclassed",
    },
    { whose: "an org's", userId: null, profileClass: null, kind: "unclassed" },
    // Its classes are another registry's.
    { whose: "another user's", userId: "user-2", profileClass: "open", kind: "unknown" },
    {
      whose: "another user's, without a class",
      userId: "user-2",
      profileClass: null,
      kind: "unknown",
    },
  ])("of $whose profile is $kind", ({ userId, profileClass, kind }) => {
    expect(speakerOrigin({ userId, profileClass }, "user-1").kind).toBe(kind);
  });

  it("is unknown once the profile is gone", () => {
    expect(speakerOrigin(undefined, "user-1")).toEqual({ kind: "unknown" });
  });
});

describe("memoryLabels", () => {
  it("tags a classed fact with its class and asks for observations that carry every tag", () => {
    expect(memoryLabels(LABELS, originOf("general"))).toEqual({
      tags: ["network:world", "compartment:work", "trust:any", "profile_class:general"],
      observationScopes: "combined",
    });
  });

  it("tags a fact from a profile without a class as unclassed", () => {
    expect(memoryLabels(LABELS, originOf(null)).tags).toEqual([
      "network:world",
      "compartment:work",
      "trust:any",
      "origin:unclassed",
    ]);
  });

  it("gives a fact of unknown origin no origin tag", () => {
    expect(memoryLabels(LABELS, { kind: "unknown" }).tags).toEqual([
      "network:world",
      "compartment:work",
      "trust:any",
    ]);
  });

  it("keeps the unclassed origin apart from a class of the same name", () => {
    expect(originTag("unclassed")).not.toBe(UNCLASSED_ORIGIN);
    expect(originTag(UNCLASSED_ORIGIN)).not.toBe(UNCLASSED_ORIGIN);
  });
});
