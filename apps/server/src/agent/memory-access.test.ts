import { describe, expect, it } from "vitest";
import { type ClassPolicy, type MemoryReader, mayBeShown, originFilter } from "./memory-access.js";

const CLASSES: ReadonlyArray<ClassPolicy> = [
  { name: "open", restricted: false },
  { name: "sealed", restricted: true },
  { name: "vault", restricted: true },
];

function reader(opts: { grants?: string[]; speakerClass?: string }): MemoryReader {
  return {
    scope:
      opts.grants === undefined
        ? null
        : { compartments: ["work"], trust: ["any"], profileClasses: opts.grants },
    speakerClass: opts.speakerClass ?? null,
  };
}

describe("originFilter", () => {
  it.each([
    {
      who: "a profile without a class or grants",
      of: reader({}),
      admits: ["origin:unclassed", "profile_class:open"],
      denies: ["profile_class:sealed", "profile_class:vault"],
    },
    {
      who: "a restricted class's own profile",
      of: reader({ speakerClass: "sealed" }),
      admits: ["origin:unclassed", "profile_class:open", "profile_class:sealed"],
      denies: ["profile_class:vault"],
    },
    {
      who: "a scope that names an open class",
      of: reader({ grants: ["open"] }),
      admits: ["profile_class:open"],
      denies: ["profile_class:sealed", "profile_class:vault"],
    },
    {
      who: "a scope granted a restricted class, on a profile of another",
      of: reader({ grants: ["sealed"], speakerClass: "vault" }),
      admits: ["profile_class:sealed", "profile_class:vault"],
      denies: undefined,
    },
    {
      // What it admits is also what it denies, so nothing passes.
      who: "a grant of a class that is gone",
      of: reader({ grants: ["gone"] }),
      admits: ["origin:unclassed"],
      denies: ["origin:unclassed"],
    },
    {
      who: "a speaker whose class is gone",
      of: reader({ speakerClass: "gone" }),
      admits: ["origin:unclassed", "profile_class:open"],
      denies: ["profile_class:sealed", "profile_class:vault"],
    },
  ])("states what $who may read", ({ of, admits, denies }) => {
    expect(originFilter(of, CLASSES)).toEqual([
      { tags: admits, match: "any_strict" },
      ...(denies === undefined ? [] : [{ not: { tags: denies, match: "any" } }]),
    ]);
  });

  it("filters by origin for a user with no classes at all", () => {
    expect(originFilter(reader({}), [])).toEqual([
      { tags: ["origin:unclassed"], match: "any_strict" },
    ]);
  });
});

describe("mayBeShown", () => {
  const ORIGINS = {
    unclassed: { kind: "unclassed" },
    open: { kind: "class", name: "open" },
    sealed: { kind: "class", name: "sealed" },
    gone: { kind: "class", name: "gone" },
    unknown: { kind: "unknown" },
  } as const;

  it.each([
    { who: "without a class or grants", of: reader({}), shown: ["unclassed", "open"] },
    {
      who: "of one restricted class",
      of: reader({ speakerClass: "sealed" }),
      shown: ["unclassed", "open", "sealed"],
    },
    {
      who: "granted one restricted class",
      of: reader({ grants: ["sealed"] }),
      shown: ["unclassed", "open", "sealed"],
    },
    {
      who: "cleared for every restricted class",
      of: reader({ grants: ["sealed"], speakerClass: "vault" }),
      shown: ["unclassed", "open", "sealed", "gone", "unknown"],
    },
    {
      who: "of a deleted class",
      of: reader({ speakerClass: "gone" }),
      shown: ["unclassed", "open"],
    },
  ])("lets a profile $who be shown $shown", ({ of, shown }) => {
    const allowed = Object.entries(ORIGINS).filter(([, origin]) => mayBeShown(of, origin, CLASSES));
    expect(allowed.map(([name]) => name)).toEqual(shown);
  });

  it("keeps nothing from a user without restricted classes", () => {
    const classes = CLASSES.filter((c) => !c.restricted);
    expect(mayBeShown(reader({}), ORIGINS.unknown, classes)).toBe(true);
    expect(mayBeShown(reader({}), ORIGINS.gone, classes)).toBe(true);
  });
});
