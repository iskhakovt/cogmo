import { describe, expect, it } from "vitest";
import { type ClassPolicy, type MemoryReader, originFilter } from "./memory-access.js";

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
      denies: [],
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
      { not: { tags: ["origin:under-repair", ...denies], match: "any" } },
    ]);
  });

  it("admits nothing to a grant of a class that is gone", () => {
    // What it admits is also what it denies.
    expect(originFilter(reader({ grants: ["gone"] }), CLASSES)).toEqual([
      { tags: ["origin:unclassed"], match: "any_strict" },
      { not: { tags: ["origin:unclassed"], match: "any" } },
    ]);
  });

  it("filters by origin for a user with no classes at all", () => {
    expect(originFilter(reader({}), [])).toEqual([
      { tags: ["origin:unclassed"], match: "any_strict" },
      { not: { tags: ["origin:under-repair"], match: "any" } },
    ]);
  });
});
