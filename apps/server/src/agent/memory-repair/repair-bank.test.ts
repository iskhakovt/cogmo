import { describe, expect, it, vi } from "vitest";
import { assertKind, expectOk } from "../../test/assertions.js";
import { FakeMemoryBank, type SeedDocument } from "../../test/fake-memory-bank.js";
import { type Decision, decide } from "./decisions.js";
import type { Inventory } from "./inventory.js";
import { previewRepair, type RepairDeps, repairBank } from "./repair-bank.js";
import { reviewDocuments } from "./review.js";

const LABELS = ["network:world", "compartment:personal", "trust:first-party"];
const CLASSES = [
  { name: "open", restricted: false, createdAt: "2026-03-01T00:00:00.000Z" },
  { name: "sealed", restricted: true, createdAt: "2026-04-01T00:00:00.000Z" },
];
const UNCLASSED = "origin:unclassed";
const OPEN = "profile_class:open";
const SEALED = "profile_class:sealed";
const NOW = new Date("2026-07-01T00:00:00Z");

/** A bank as the writers before the one-origin rule left it. */
const LEGACY: ReadonlyArray<SeedDocument> = [
  { id: "plain", tags: LABELS, facts: [{ id: "plain-1" }, { id: "plain-2" }] },
  { id: "sealed", tags: [...LABELS, SEALED], facts: [{ id: "sealed-1" }] },
  { id: "both", tags: [...LABELS, OPEN, SEALED], facts: [{ id: "both-1" }] },
  { id: "gone", tags: [...LABELS, "profile_class:gone"], facts: [{ id: "gone-1" }] },
  {
    id: "mixed",
    tags: [...LABELS, OPEN],
    facts: [
      { id: "mixed-1" },
      { id: "mixed-2", tags: [...LABELS, SEALED] },
      { id: "mixed-3", tags: LABELS },
    ],
  },
];

function audited(bank: FakeMemoryBank): Inventory {
  return {
    version: 1,
    userId: "user-1",
    takenAt: NOW.toISOString(),
    classes: CLASSES,
    speakers: {},
    ...bank.contents(),
  };
}

function decisions(inventory: Inventory, origins: Record<string, string | null>): Decision[] {
  const documents = reviewDocuments(inventory, []);
  return Object.entries(origins).map(([id, origin]) =>
    decide(
      documents.filter((d) => d.id === id),
      origin,
      NOW,
    ),
  );
}

const DECIDED = { plain: UNCLASSED, both: SEALED, gone: null, mixed: SEALED };

function setup() {
  const bank = new FakeMemoryBank(LEGACY);
  let clock = 0;
  let cleared = false;
  const recorded: Decision[] = [];
  const settled: string[][] = [];
  const deps: RepairDeps = {
    bank,
    journal: {
      recordDecision: async (decision) => {
        recorded.push(decision);
      },
      areObservationsCleared: async () => cleared,
      setObservationsCleared: async (value) => {
        cleared = value;
      },
    },
    settleOwedWrites: async (documentIds) => {
      bank.beforeCall("settle owed writes");
      settled.push([...documentIds]);
    },
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
      bank.tick();
    },
    progress: () => {},
  };
  return { bank, deps, recorded, settled };
}

const WAIT = { settleMs: 600_000, pollMs: 5_000 };

async function legacyRepair() {
  const { bank, deps, recorded, settled } = setup();
  const inventory = audited(bank);
  const args = {
    audited: inventory,
    classes: CLASSES,
    decisions: decisions(inventory, DECIDED),
    ...WAIT,
  };
  return { bank, deps, recorded, settled, args, before: bank.contents() };
}

function tagsByFact(bank: FakeMemoryBank): Record<string, string[]> {
  return Object.fromEntries(bank.facts.map((f) => [f.id, [...f.tags].sort()]));
}

const sorted = (...tags: string[]) => [...LABELS, ...tags].sort();

const REPAIRED = {
  "plain-1": sorted(UNCLASSED),
  "plain-2": sorted(UNCLASSED),
  "sealed-1": sorted(SEALED),
  "both-1": sorted(SEALED),
  "gone-1": sorted(),
  "mixed-1": sorted(SEALED),
  "mixed-2": sorted(SEALED),
  "mixed-3": sorted(SEALED),
};

describe("repairBank", () => {
  it("gives every fact its one decided origin and rebuilds observations from them", async () => {
    const { bank, deps, args, before } = await legacyRepair();
    expect(before.observations.some((o) => o.tags.length === 1)).toBe(true);

    const repaired = expectOk(await repairBank(deps, args));

    expect(repaired).toEqual({ relabelled: 5, withheldFactIds: ["gone-1"] });
    expect(tagsByFact(bank)).toEqual(REPAIRED);
    const facts = new Map(bank.facts.map((f) => [f.id, f]));
    expect(bank.observations).not.toHaveLength(0);
    for (const o of bank.observations) {
      for (const id of o.sourceIds) {
        expect([...(facts.get(id)?.tags ?? [])].sort()).toEqual([...o.tags].sort());
      }
    }
  });

  it("keeps every id, text and date", async () => {
    const { bank, deps, args, before } = await legacyRepair();

    expectOk(await repairBank(deps, args));

    const kept = (facts: typeof before.facts) =>
      facts.map(({ tags: _, consolidation: __, ...rest }) => rest);
    expect(kept(bank.facts)).toEqual(kept(before.facts));
    expect(bank.documents.map((d) => [d.id, d.createdAt])).toEqual(
      before.documents.map((d) => [d.id, d.createdAt]),
    );
  });

  it("changes nothing the second time", async () => {
    const { bank, deps, args } = await legacyRepair();
    expectOk(await repairBank(deps, args));
    const [after, calls] = [bank.contents(), bank.calls.length];

    expect(expectOk(await repairBank(deps, args)).relabelled).toBe(0);

    expect(bank.calls).toHaveLength(calls);
    expect(bank.contents()).toEqual(after);
  });

  it("finishes from wherever an earlier run died", async () => {
    const whole = await legacyRepair();
    expectOk(await repairBank(whole.deps, whole.args));
    const steps = whole.bank.calls.length;
    expect(steps).toBeGreaterThan(5);

    for (let died = 0; died < steps; died++) {
      const { bank, deps, args } = await legacyRepair();
      bank.beforeCall = () => {
        if (bank.calls.length === died) throw new Error("the process died");
      };
      await expect(repairBank(deps, args)).rejects.toThrow("the process died");
      bank.beforeCall = () => {};

      expectOk(await repairBank(deps, args));
      expect(tagsByFact(bank)).toEqual(REPAIRED);
    }
  });

  it("asks again when Hindsight lost the consolidation, and when one failed", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.failing.add("plain-1");
    bank.beforeCall = (call) => {
      if (call === "clear") bank.failing.add("plain-1");
    };

    expectOk(await repairBank(deps, args));

    expect(bank.calls.filter((c) => c === "consolidate")).toHaveLength(2);
    expect(bank.facts.every((f) => f.consolidation === "done")).toBe(true);
  });

  it("gives up on a bank that never settles, and says what is left", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.stuck = true;

    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toEqual({
      kind: "not_settled",
      openOperations: 1,
      waitingFacts: 8,
      failedFacts: 0,
    });
  });

  it("gives up on an earlier run's work that never ends, before it changes anything", async () => {
    const { bank, deps, args } = await legacyRepair();
    await bank.consolidate();
    bank.stuck = true;

    const error = (await repairBank(deps, args))._unsafeUnwrapErr();

    expect(error).toMatchObject({ kind: "not_settled", openOperations: 1, waitingFacts: 0 });
    expect(bank.calls).toEqual(["consolidate"]);
  });

  it("gives up on a quiet bank that ignores five requests to consolidate", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.loseSubmissions = true;
    bank.idle = true;

    const error = (await repairBank(deps, args))._unsafeUnwrapErr();

    expect(error).toEqual({
      kind: "not_settled",
      openOperations: 0,
      waitingFacts: 8,
      failedFacts: 0,
    });
    expect(bank.calls.filter((c) => c === "consolidate")).toHaveLength(5);
  });

  it("rides out a Hindsight that fails while it waits", async () => {
    const { bank, deps, args } = await legacyRepair();
    const { sleep } = deps;
    let waits = 0;
    const flaky: RepairDeps = {
      ...deps,
      sleep: async (ms) => {
        await sleep(ms);
        if (++waits === 1) bank.down = 3;
      },
    };

    expectOk(await repairBank(flaky, args));

    expect(waits).toBeGreaterThan(3);
    expect(tagsByFact(bank)).toEqual(REPAIRED);
  });

  it("ends when Hindsight stays away, and is finished by another run", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.beforeCall = (call) => {
      if (call === "relabel both") bank.down = Number.POSITIVE_INFINITY;
    };

    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      operation: "update document",
      status: 503,
    });

    bank.beforeCall = () => {};
    bank.down = 0;
    expectOk(await repairBank(deps, args));
    expect(tagsByFact(bank)).toEqual(REPAIRED);
  });

  it("fails on an observation whose tags aren't its fact's", async () => {
    const { bank, deps, args } = await legacyRepair();
    expectOk(await repairBank(deps, args));
    bank.observations.push({ id: "stale", text: "x", tags: [OPEN], sourceIds: ["sealed-1"] });

    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toEqual({
      kind: "not_verified",
      issues: [{ kind: "observation_tags", id: "stale" }],
    });
  });

  it("deletes observations it finds with other tags than their facts, or no fact", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.observations.push(
      { id: "stale", text: "x", tags: [OPEN], sourceIds: ["sealed-1"] },
      { id: "orphan", text: "x", tags: [OPEN], sourceIds: [] },
    );

    expectOk(await repairBank(deps, args));

    expect(bank.observations.map((o) => o.id)).not.toContain("stale");
    expect(bank.observations.map((o) => o.id)).not.toContain("orphan");
  });

  it.each([
    { sources: "none", sourceIds: [] },
    { sources: "one the bank doesn't hold", sourceIds: ["nowhere"] },
  ])("fails on an observation with $sources for a source", async ({ sourceIds }) => {
    const { bank, deps, args } = await legacyRepair();
    expectOk(await repairBank(deps, args));
    bank.observations.push({ id: "orphan", text: "x", tags: [OPEN], sourceIds });

    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toEqual({
      kind: "not_verified",
      issues: [{ kind: "observation_sources", id: "orphan" }],
    });
  });

  it("keeps no text that a rebuilt observation took from one of another origin", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.observations.push({
      id: "stale",
      text: "text of sealed-1",
      tags: [...LABELS, UNCLASSED],
      sourceIds: ["sealed-1"],
    });
    bank.citesOnlyNew = true;

    expectOk(await repairBank(deps, args));

    const open = bank.observations.filter((o) => o.tags.includes(UNCLASSED));
    expect(open).not.toHaveLength(0);
    expect(open.filter((o) => o.text.includes("sealed"))).toEqual([]);
  });

  it("deletes the observations again when a consolidation it hadn't seen ran across the delete", async () => {
    const { bank, deps, args } = await legacyRepair();
    const unseen = {
      id: "late",
      text: "text of sealed-1",
      tags: [...LABELS, UNCLASSED],
      sourceIds: ["plain-1"],
    };
    const clear = vi.spyOn(bank, "clearObservations").mockImplementationOnce(async () => {
      const cleared = await FakeMemoryBank.prototype.clearObservations.call(bank);
      bank.endUnseen(unseen);
      return cleared;
    });

    expectOk(await repairBank(deps, args));

    expect(clear).toHaveBeenCalledTimes(2);
    const open = bank.observations.filter((o) => o.tags.includes(UNCLASSED));
    expect(open).not.toHaveLength(0);
    expect(open.filter((o) => o.text.includes("sealed"))).toEqual([]);
  });

  it("gives up on a bank that keeps consolidating across the delete", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.clearObservations = async () => {
      const cleared = await FakeMemoryBank.prototype.clearObservations.call(bank);
      bank.endUnseen({ id: "late", text: "x", tags: [], sourceIds: [] });
      await deps.sleep(args.settleMs);
      return cleared;
    };
    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toMatchObject({
      kind: "not_settled",
    });
  });

  it("deletes the observations again for a decision made after they were rebuilt", async () => {
    const { bank, deps, args } = await legacyRepair();
    expectOk(await repairBank(deps, args));
    const [, ...rest] = args.decisions;
    const other = [...rest, ...decisions(args.audited, { plain: SEALED })];

    expectOk(await repairBank(deps, { ...args, decisions: other }));

    expect(bank.calls.filter((c) => c === "clear")).toHaveLength(2);
  });

  it("doesn't delete the rebuilt observations again when a run timed out on them", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.beforeCall = (call) => {
      bank.stuck = call === "consolidate";
    };
    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toMatchObject({
      kind: "not_settled",
    });
    bank.stuck = false;

    expectOk(await repairBank(deps, args));

    expect(bank.calls.filter((c) => c === "clear")).toHaveLength(1);
  });

  it("writes down the origin of a document it relabels without a decision, before it does", async () => {
    const { bank, deps, recorded, args } = await legacyRepair();
    let atFirstCall: number | undefined;
    bank.beforeCall = (call) => {
      if (call.startsWith("relabel")) atFirstCall ??= recorded.length;
    };

    expectOk(await repairBank(deps, args));

    expect(atFirstCall).toBe(1);
    expect(recorded.map((d) => [d.origin, d.documents.map((x) => x.id)])).toEqual([
      [SEALED, ["sealed"]],
    ]);
  });

  // The relabel reaches whatever the document holds by then, and labels it as decided.
  it.each(["plain", "sealed"])(
    "leaves %s undecided when it was replaced just before its relabel",
    async (id) => {
      const { bank, deps, recorded, args } = await legacyRepair();
      bank.beforeCall = (call) => {
        if (call !== `relabel ${id}`) return;
        bank.beforeCall = () => {};
        bank.retain({ id, tags: [...LABELS, SEALED], facts: [{ id: "replaced" }] });
      };
      expect((await repairBank(deps, args))._unsafeUnwrapErr()).toMatchObject({
        kind: "not_verified",
      });

      const again = { ...args, audited: audited(bank) };
      const known = [...args.decisions, ...recorded];
      expect((await repairBank(deps, { ...again, decisions: known }))._unsafeUnwrapErr()).toEqual({
        kind: "undecided",
        documentIds: [id],
      });
    },
  );

  it("fails when a fact arrives while it runs", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.beforeCall = (call) => {
      if (call !== "relabel gone") return;
      bank.retain({
        id: "late",
        tags: [...LABELS, UNCLASSED],
        scopes: "combined",
        facts: [{ id: "late-1" }],
      });
    };

    const error = (await repairBank(deps, args))._unsafeUnwrapErr();

    assertKind(error, "not_verified");
    expect(error.issues).toContainEqual({ kind: "changed", id: "late-1" });
  });

  it("doesn't call a bank verified that took on work as it was read", async () => {
    const { bank, deps, args } = await legacyRepair();
    const read = bank.read.bind(bank);
    bank.read = async () => {
      const contents = await read();
      const settled = bank.facts.every((f) => f.consolidation === "done");
      if (bank.calls.length > 0 && settled) await bank.consolidate();
      return contents;
    };

    expect((await repairBank(deps, args))._unsafeUnwrapErr()).toEqual({ kind: "busy" });
  });

  // Each begins and ends between two of the last check's requests, so none is open.
  it.each([
    { write: "before", at: "read", after: 1 },
    { write: "after", at: "read", after: 2 },
  ])(
    "doesn't call a bank verified that a write changed $write its second read",
    async ({ after }) => {
      const { bank, deps, args } = await legacyRepair();
      expectOk(await repairBank(deps, args));
      const read = bank.read.bind(bank);
      let reads = 0;
      bank.read = async () => {
        const contents = await read();
        // The run's plan reads twice and its wait once.
        if (++reads === 3 + after) {
          bank.retain({ id: "gone", tags: [...LABELS, UNCLASSED], facts: [{ id: "gone-1" }] });
          bank.tick();
        }
        return contents;
      };

      expect((await repairBank(deps, args))._unsafeUnwrapErr()).toEqual({ kind: "busy" });
    },
  );

  it("has the writes owed for the bank's documents recorded as done before it relabels one", async () => {
    const { bank, deps, settled, args } = await legacyRepair();
    const order: string[] = [];
    bank.beforeCall = (call) => order.push(call);

    expectOk(await repairBank(deps, args));

    expect(settled).toEqual([LEGACY.map((d) => d.id)]);
    expect(order[0]).toBe("settle owed writes");
  });

  it("fails when a document it corrected is retained again under its id", async () => {
    const { bank, deps, args } = await legacyRepair();
    bank.beforeCall = (call) => {
      if (call !== "relabel gone") return;
      bank.retain({
        id: "both",
        tags: [...LABELS, OPEN],
        scopes: "combined",
        facts: [{ id: "both-new" }],
      });
    };

    const error = (await repairBank(deps, args))._unsafeUnwrapErr();

    assertKind(error, "not_verified");
    expect(error.issues).toContainEqual({ kind: "fact_origin", id: "both-new" });
  });
});

describe("previewRepair", () => {
  it("names the documents to change and changes nothing", async () => {
    const { bank, args, before } = await legacyRepair();

    const plan = expectOk(await previewRepair({ bank }, args));

    expect(plan.relabel.map((r) => r.documentId).sort()).toEqual([
      "both",
      "gone",
      "mixed",
      "plain",
      "sealed",
    ]);
    expect(Object.fromEntries(plan.targets)).toEqual({ ...DECIDED, sealed: SEALED });
    expect(bank.contents()).toEqual(before);
  });

  it("refuses while an operation is open", async () => {
    const { bank, args } = await legacyRepair();
    bank.retain({ id: "late", tags: LABELS, facts: [] });

    expect((await previewRepair({ bank }, args))._unsafeUnwrapErr()).toEqual({ kind: "busy" });
  });

  it("refuses while a document with a disputed origin is undecided", async () => {
    const { bank, args } = await legacyRepair();
    const some = { ...args, decisions: args.decisions.slice(0, 2) };

    expect((await previewRepair({ bank }, some))._unsafeUnwrapErr()).toEqual({
      kind: "undecided",
      documentIds: ["gone", "mixed"],
    });
  });

  it("refuses a decision for a class that is gone since", async () => {
    const { bank, args } = await legacyRepair();
    const classes = CLASSES.filter((c) => c.name !== "sealed");

    const withdrawn = {
      ...args,
      classes,
      decisions: [...args.decisions, ...decisions(args.audited, { sealed: SEALED })],
    };

    expect((await previewRepair({ bank }, withdrawn))._unsafeUnwrapErr()).toEqual({
      kind: "decided_on_unknown_class",
      documentIds: ["sealed", "both", "mixed"],
    });
  });

  it.each([
    {
      change: "a document retained since",
      by: (bank: FakeMemoryBank) => {
        bank.retain({ id: "late", tags: LABELS, facts: [{ id: "late-1" }] });
      },
      ids: ["late", "late-1"],
    },
    {
      change: "a fact edited since",
      by: (bank: FakeMemoryBank) => {
        bank.facts = bank.facts.map((f) => (f.id === "both-1" ? { ...f, text: "edited" } : f));
      },
      ids: ["both-1"],
    },
    {
      change: "a fact whose context was edited since",
      by: (bank: FakeMemoryBank) => {
        bank.facts = bank.facts.map((f) => (f.id === "both-1" ? { ...f, context: "more" } : f));
      },
      ids: ["both-1"],
    },
    {
      change: "a fact linked to another name since",
      by: (bank: FakeMemoryBank) => {
        bank.facts = bank.facts.map((f) => (f.id === "both-1" ? { ...f, entities: ["Porto"] } : f));
      },
      ids: ["both-1"],
    },
    {
      change: "a fact given other metadata since",
      by: (bank: FakeMemoryBank) => {
        bank.facts = bank.facts.map((f) =>
          f.id === "both-1" ? { ...f, metadata: { ...f.metadata, note: "more" } } : f,
        );
      },
      ids: ["both-1"],
    },
    {
      change: "a document whose text was replaced since",
      by: (bank: FakeMemoryBank) => {
        bank.documents = bank.documents.map((d) =>
          d.id === "both" ? { ...d, contentHash: "other" } : d,
        );
      },
      ids: ["both"],
    },
    {
      change: "an undecided document given another origin since",
      by: (bank: FakeMemoryBank) => {
        bank.documents = bank.documents.map((d) =>
          d.id === "sealed" ? { ...d, tags: [...LABELS, OPEN] } : d,
        );
        bank.facts = bank.facts.map((f) =>
          f.id === "sealed-1" ? { ...f, tags: [...LABELS, OPEN] } : f,
        );
      },
      ids: ["sealed", "sealed-1"],
    },
  ])("refuses $change", async ({ by, ids }) => {
    const { bank, args } = await legacyRepair();
    by(bank);
    bank.tick();

    expect((await previewRepair({ bank }, args))._unsafeUnwrapErr()).toEqual({
      kind: "changed_since_audit",
      ids,
    });
  });

  it("refuses a fact without a document, which no relabel reaches", async () => {
    const { bank, args } = await legacyRepair();
    bank.facts = bank.facts.map((f) => (f.id === "plain-1" ? { ...f, documentId: null } : f));

    expect((await previewRepair({ bank }, args))._unsafeUnwrapErr()).toEqual({
      kind: "facts_without_document",
      factIds: ["plain-1"],
    });
  });
});
