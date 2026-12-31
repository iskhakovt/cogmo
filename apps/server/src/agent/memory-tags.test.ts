import { describe, expect, it } from "vitest";
import {
  commonOrigin,
  type MemoryOrigin,
  memoryLabels,
  originFrom,
  originOf,
  originTag,
  recordedOrigin,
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

const SEALED: MemoryOrigin = { kind: "class", name: "sealed" };
const UNCLASSED: MemoryOrigin = { kind: "unclassed" };
const UNKNOWN: MemoryOrigin = { kind: "unknown" };

describe("a recorded origin", () => {
  it.each([
    { origin: SEALED, recorded: "profile_class:sealed" },
    { origin: UNCLASSED, recorded: "origin:unclassed" },
    { origin: UNKNOWN, recorded: null },
  ])("records $origin.kind as $recorded and reads it back", ({ origin, recorded }) => {
    expect(recordedOrigin(origin)).toBe(recorded);
    expect(originFrom(recorded)).toEqual(origin);
  });

  it("refuses a tag that names no origin", () => {
    expect(() => originFrom("trust:any")).toThrow("names none");
  });
});

describe("commonOrigin", () => {
  it.each([
    { of: "one class", origins: [SEALED, SEALED], common: SEALED },
    { of: "no class", origins: [UNCLASSED], common: UNCLASSED },
    {
      of: "two classes",
      origins: [SEALED, { kind: "class" as const, name: "x" }],
      common: UNKNOWN,
    },
    { of: "a class and none", origins: [SEALED, UNCLASSED], common: UNKNOWN },
    { of: "a class and an unknown", origins: [SEALED, UNKNOWN], common: UNKNOWN },
    { of: "nothing", origins: [], common: UNKNOWN },
  ])("of $of is $common.kind", ({ origins, common }) => {
    expect(commonOrigin(origins)).toEqual(common);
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
