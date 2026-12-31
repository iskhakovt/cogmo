/**
 * The repair against a real Hindsight whose bank was filled as facts were
 * retained before they had one origin: `per_tag` observations, no marker on
 * facts without a class. Its model is Hindsight's mock.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type RetainRequest, sdk } from "@vectorize-io/hindsight-client";
import { afterAll, beforeAll, describe, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { HindsightMemoryProvider } from "../../memory/hindsight.js";
import { HindsightMemoryBank } from "../../memory/hindsight-bank.js";
import { createHindsightClients } from "../../memory/hindsight-clients.js";
import type { BankContents } from "../../memory/memory-bank.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { type MockHindsight, startMockHindsight } from "../../test/mock-hindsight.js";
import type { MemoryReader } from "../memory-access.js";
import { createService, type Service } from "../service.js";
import { decide } from "./decisions.js";
import type { Inventory } from "./inventory.js";
import { type RepairArgs, type RepairDeps, repairBank } from "./repair-bank.js";
import { reviewDocuments } from "./review.js";

const LABELS = ["network:world", "compartment:personal", "trust:first-party"];
const CLASSES = [
  { name: "open", restricted: false, createdAt: "2026-03-01T00:00:00.000Z" },
  { name: "sealed", restricted: true, createdAt: "2026-04-01T00:00:00.000Z" },
];
const UNCLASSED = "origin:unclassed";
const SEALED = "profile_class:sealed";

const OUTSIDER: MemoryReader = { scope: null, speakerClass: null };
const INSIDER: MemoryReader = { scope: null, speakerClass: "sealed" };
const QUERY = "the user's weekend";

/** A document per case, one sentence each: the mock model extracts a fact per sentence. */
const LEGACY = {
  plain: { origins: [], decided: UNCLASSED },
  sealed: { origins: [SEALED], decided: undefined },
  both: { origins: ["profile_class:open", SEALED], decided: SEALED },
  gone: { origins: ["profile_class:gone"], decided: null },
  misread: { origins: [], decided: SEALED },
  // Two facts of one document with an origin each, so the document has both.
  split: { origins: [UNCLASSED], second: [SEALED], decided: SEALED },
  hidden: { origins: [UNCLASSED], second: [SEALED], decided: null },
} as const;
type Case = keyof typeof LEGACY;
const CASES: ReadonlyArray<Case> = [
  "plain",
  "sealed",
  "both",
  "gone",
  "misread",
  "split",
  "hidden",
];

let hindsight: MockHindsight;
let bank: HindsightMemoryBank;

beforeAll(async () => {
  hindsight = await startMockHindsight(() => {
    throw new Error("nothing reflects here");
  });
  bank = new HindsightMemoryBank(hindsight.url, hindsight.apiKey);
});

afterAll(() => hindsight?.stop());

async function retain(bankId: string, items: RetainRequest["items"]): Promise<void> {
  // A document of several items is taken only in a synchronous call.
  const isOneEach = new Set(items.map((i) => i.document_id)).size === items.length;
  const { sdkClient } = createHindsightClients(hindsight.url, hindsight.apiKey);
  await sdk.retainMemories({
    client: sdkClient,
    path: { bank_id: bankId },
    body: { items, async: isOneEach },
    throwOnError: true,
  });
}

/** The bank's own setting, which overrides the server's. */
async function setAutomatic(bankId: string, on: boolean): Promise<void> {
  const { sdkClient } = createHindsightClients(hindsight.url, hindsight.apiKey);
  await sdk.updateBankConfig({
    client: sdkClient,
    path: { bank_id: bankId },
    body: { updates: { enable_auto_consolidation: on } },
    throwOnError: true,
  });
}

/** How many operations Hindsight ever took on for a bank. */
async function accepted(bankId: string): Promise<number> {
  const { sdkClient } = createHindsightClients(hindsight.url, hindsight.apiKey);
  const { data } = await sdk.listOperations({
    client: sdkClient,
    path: { bank_id: bankId },
    throwOnError: true,
  });
  return data.total;
}

const sentence = (name: string) => `The user has a weekend plan at work named ${name}.`;

/** A bank as an installation has it before the repair, its audit and the owner's decisions. */
async function legacyBank(): Promise<{ bankId: string; args: RepairArgs; before: BankContents }> {
  const bankId = `repair-${randomUUID()}`;
  await retain(
    bankId,
    CASES.flatMap((name) => {
      const legacy = LEGACY[name];
      const item = {
        content: sentence(name),
        document_id: name,
        tags: [...LABELS, ...legacy.origins],
        metadata: { source: "conversation" },
        observation_scopes: "per_tag" as const,
        timestamp: "2026-02-03T10:00:00Z",
      };
      return "second" in legacy
        ? [
            item,
            {
              ...item,
              content: sentence(`${name} again`),
              tags: [...LABELS, ...legacy.second],
            },
          ]
        : [item];
    }),
  );
  await hindsight.settledRows(bankId, CASES.length);
  await setAutomatic(bankId, false);
  const before = expectOk(await bank.read(bankId));
  const audited: Inventory = {
    version: 1,
    userId: bankId,
    takenAt: new Date().toISOString(),
    classes: CLASSES,
    speakers: {},
    ...before,
  };
  const documents = reviewDocuments(audited, []);
  const decisions = CASES.flatMap((name) => {
    const { decided } = LEGACY[name];
    return decided === undefined
      ? []
      : [
          decide(
            documents.filter((d) => d.id === name),
            decided,
            new Date(),
          ),
        ];
  });
  const args = { audited, classes: CLASSES, decisions, settleMs: 60_000, pollMs: 500 };
  return { bankId, args, before };
}

function deps(over: Partial<RepairDeps> = {}): RepairDeps {
  let cleared = false;
  return {
    bank,
    journal: {
      recordDecision: async () => {},
      areObservationsCleared: async () => cleared,
      setObservationsCleared: async (value) => {
        cleared = value;
      },
    },
    settleOwedWrites: async () => {},
    sleep: (ms) => sleep(ms),
    now: () => new Date(),
    progress: () => {},
    ...over,
  };
}

/** The cases a reader recalls, by kind of row. */
async function seen(bankId: string, reader: MemoryReader) {
  const memory = new HindsightMemoryProvider(hindsight.url, { apiKey: hindsight.apiKey });
  const service = createService(
    memory,
    bankId,
    [reader],
    CLASSES,
    mock<Service["files"]>(),
    mock<Service["coreMemory"]>(),
    async () => {
      throw new Error("no staging here");
    },
  );
  const { memories } = await service.memory.recall(QUERY, { maxTokens: 50_000 });
  const named = (kind: "observation" | "fact") =>
    CASES.filter((name) =>
      memories.some(
        (m) =>
          (m.type === "observation") === (kind === "observation") &&
          m.content.includes(sentence(name).slice(0, -1)),
      ),
    );
  return { facts: named("fact"), observations: named("observation") };
}

function identities(contents: BankContents) {
  return contents.facts
    .map(({ tags: _, consolidation: __, ...rest }) => rest)
    .sort((a, b) => a.id.localeCompare(b.id));
}

describe.concurrent("repairing a bank older than the one-origin rule", () => {
  it("shows each reader what was decided, facts and observations alike", async ({ expect }) => {
    const { bankId, args, before } = await legacyBank();
    // As stored: the outsider gets the open half of the fact of two classes.
    expect((await seen(bankId, OUTSIDER)).observations).toContain("both");

    const run = deps();
    const repaired = expectOk(await repairBank(run, args));

    expect(repaired.relabelled).toBe(CASES.length);
    expect(await seen(bankId, OUTSIDER)).toEqual({ facts: ["plain"], observations: ["plain"] });
    const inside = ["plain", "sealed", "both", "misread", "split"];
    expect(await seen(bankId, INSIDER)).toEqual({ facts: inside, observations: inside });

    const after = expectOk(await bank.read(bankId));
    expect(identities(after)).toEqual(identities(before));
    expect(
      after.observations.filter((o) => before.observations.some((b) => b.id === o.id)),
    ).toEqual([]);
    const withheld = after.facts
      .filter((f) => f.documentId === "gone" || f.documentId === "hidden")
      .map((f) => f.id);
    expect(withheld).not.toHaveLength(0);
    expect([...repaired.withheldFactIds].sort()).toEqual(withheld.sort());

    // The second run finds nothing to do and verifies the same bank.
    expect(expectOk(await repairBank(run, args)).relabelled).toBe(0);
    expect(expectOk(await bank.read(bankId))).toEqual(after);
  });

  it("finishes a run that died halfway", async ({ expect }) => {
    const { bankId, args } = await legacyBank();
    let relabels = 0;
    const dying = new HindsightMemoryBank(hindsight.url, hindsight.apiKey);
    const relabel = dying.relabelDocument.bind(dying);
    dying.relabelDocument = async (...call) => {
      if (++relabels === 3) throw new Error("the process died");
      return relabel(...call);
    };
    await expect(repairBank(deps({ bank: dying }), args)).rejects.toThrow("the process died");

    expectOk(await repairBank(deps(), args));

    expect((await seen(bankId, OUTSIDER)).facts).toEqual(["plain"]);
  });

  // What the repair rests on: with the setting off, a relabel and a delete leave
  // facts waiting and start nothing that could write an observation back.
  it("has Hindsight consolidate only when asked", async ({ expect }) => {
    const { bankId, args } = await legacyBank();
    await setAutomatic(bankId, true);
    expect((await repairBank(deps(), args))._unsafeUnwrapErr()).toEqual({
      kind: "consolidates_by_itself",
    });
    const operations = await accepted(bankId);
    const relabel = (origin: string) =>
      bank.relabelDocument(bankId, "misread", [...LABELS, origin]).then(expectOk);

    await setAutomatic(bankId, false);
    await relabel(SEALED);
    expectOk(await bank.clearObservations(bankId));
    expect(await accepted(bankId)).toBe(operations);
    const { facts, observations } = expectOk(await bank.read(bankId));
    expect(observations).toEqual([]);
    expect(facts.every((f) => f.consolidation === "pending")).toBe(true);

    await setAutomatic(bankId, true);
    await relabel(UNCLASSED);
    expect(await accepted(bankId)).toBeGreaterThan(operations);
  });

  it("refuses a bank a late retain has changed", async ({ expect }) => {
    const { bankId, args } = await legacyBank();
    await retain(bankId, [
      {
        content: sentence("late"),
        document_id: "late",
        tags: LABELS,
        observation_scopes: "combined",
      },
    ]);

    const error = (await repairBank(deps(), args))._unsafeUnwrapErr();

    assertKind(error, "changed_since_audit");
    expect(error.ids).toContain("late");
  });
});
