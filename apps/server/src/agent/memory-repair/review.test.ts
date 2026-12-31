import { describe, expect, it } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import { FakeMemoryBank, type SeedDocument } from "../../test/fake-memory-bank.js";
import { decide } from "./decisions.js";
import type { Inventory } from "./inventory.js";
import { groupDocuments, reviewDocuments } from "./review.js";

const TAGS = ["trust:first-party"];
const CLASSES = [
  { name: "sealed", restricted: true, createdAt: "2026-06-15T00:00:00.000Z" },
  { name: "open", restricted: false, createdAt: "2026-06-20T00:00:00.000Z" },
];

async function review(
  seed: ReadonlyArray<SeedDocument>,
  opts: Partial<Pick<Inventory, "classes" | "speakers">> = {},
  decisions: Parameters<typeof reviewDocuments>[1] = [],
) {
  const contents = new FakeMemoryBank(seed).contents();
  return reviewDocuments({ classes: CLASSES, speakers: {}, ...opts, ...contents }, decisions);
}

describe("reviewDocuments", () => {
  it.each([
    { origin: "no origin", tags: [], fact: undefined, problem: "no_origin" },
    { origin: "one live class", tags: ["profile_class:open"], fact: undefined, problem: null },
    { origin: "unclassed", tags: ["origin:unclassed"], fact: undefined, problem: null },
    {
      origin: "a class that is gone",
      tags: ["profile_class:gone"],
      fact: undefined,
      problem: "unknown_class",
    },
    {
      origin: "two classes",
      tags: ["profile_class:open", "profile_class:sealed"],
      fact: undefined,
      problem: "several_origins",
    },
    {
      origin: "one class, on a fact of another",
      tags: ["profile_class:open"],
      fact: ["profile_class:sealed"],
      problem: "facts_differ",
    },
    {
      origin: "one class, on a fact without one",
      tags: ["profile_class:open"],
      fact: [],
      problem: "facts_differ",
    },
    {
      origin: "none, on a fact with one",
      tags: [],
      fact: ["profile_class:open"],
      problem: "facts_differ",
    },
  ])("a document of $origin: $problem", async ({ tags, fact, problem }) => {
    const documents = await review([
      {
        id: "d",
        tags: [...TAGS, ...tags],
        facts: [{ id: "f", ...(fact !== undefined && { tags: [...TAGS, ...fact] }) }],
      },
    ]);
    expect(documents.map((d) => d.problem)).toEqual([problem]);
  });

  it("tells a document written before the oldest class", async () => {
    const seed = ["2026-06-14T23:59:59Z", "2026-06-15T00:00:00Z"].map((createdAt, i) => ({
      id: `d${i}`,
      tags: TAGS,
      createdAt,
      facts: [],
    }));
    expect((await review(seed)).map((d) => d.beforeClasses)).toEqual([true, false]);
    expect((await review(seed, { classes: [] })).map((d) => d.beforeClasses)).toEqual([true, true]);
  });
});

describe("a decision", () => {
  const seed = {
    id: "d",
    tags: [...TAGS, "profile_class:open"],
    text: "the source",
    facts: [{ id: "f", text: "a fact", context: "beside it" }],
  };
  const NOW = new Date("2026-07-01T00:00:00Z");

  it.each([
    { change: "nothing", to: seed, problem: null },
    { change: "its origin", to: { ...seed, tags: [...TAGS, "origin:unclassed"] }, problem: null },
    {
      change: "a fact's text",
      to: { ...seed, facts: [{ id: "f", text: "x", context: "beside it" }] },
    },
    { change: "a fact's context", to: { ...seed, facts: [{ id: "f", text: "a fact" }] } },
    { change: "a fact's id", to: { ...seed, facts: [{ ...seed.facts[0], id: "g" }] } },
    { change: "its source text", to: { ...seed, text: "another" } },
  ])("is asked for again after a change of $change: $problem", async ({ to, ...expected }) => {
    const decided = decide(await review([seed]), "profile_class:open", NOW);

    const [document] = await review([to], {}, [decided]);

    expect(document?.problem).toBe("problem" in expected ? null : "changed_since_decision");
  });
});

describe("groupDocuments", () => {
  const seed: ReadonlyArray<SeedDocument> = [
    { id: "a", tags: TAGS, facts: [{ id: "a1", source: "conversation" }] },
    { id: "b", tags: TAGS, facts: [{ id: "b1", source: "conversation" }] },
    { id: "skill", tags: TAGS, facts: [{ id: "s1", source: "skill" }] },
    { id: "early", tags: TAGS, facts: [{ id: "e1" }], createdAt: "2026-01-01T00:00:00Z" },
    { id: "spoken", tags: TAGS, facts: [{ id: "p1" }] },
    { id: "fine", tags: [...TAGS, "profile_class:open"], facts: [{ id: "x1" }] },
  ].map((d) => ({ createdAt: "2026-07-01T00:00:00Z", ...d }));

  it("puts together only documents alike in problem, source, speakers and time", async () => {
    const groups = groupDocuments(await review(seed, { speakers: { spoken: ["p-1"] } }));

    expect(groups.map((g) => g.documents.map((d) => d.id)).sort()).toEqual([
      ["a", "b"],
      ["early"],
      ["fine"],
      ["skill"],
      ["spoken"],
    ]);
    expect(groups.at(-1)?.problem).toBeNull();
  });

  it("names a group the same in a later audit", async () => {
    const idOf = async (documents: ReadonlyArray<SeedDocument>) =>
      groupDocuments(await review(documents)).find((g) => g.source === "skill")?.id;
    expect(await idOf(seed.slice(2))).toBe(await idOf(seed));
  });

  it("names a group anew once it holds a document its review didn't show", async () => {
    const idOf = async (documents: ReadonlyArray<SeedDocument>) =>
      groupDocuments(await review(documents)).find((g) => g.source === "conversation")?.id;
    const [a, b] = seed;
    expect(await idOf([expectDefined(a, "a")])).not.toBe(await idOf(seed));
    const edited = { ...expectDefined(b, "b"), facts: [{ id: "b1", text: "edited" }] };
    expect(await idOf([expectDefined(a, "a"), edited])).not.toBe(await idOf(seed));
  });
});
