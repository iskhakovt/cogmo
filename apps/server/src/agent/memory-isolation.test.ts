/**
 * Memory isolation over a small universe, exhaustively: every fact both
 * writers can write and rows neither should, every reader, recall and reflect,
 * with and without a caller's filter. Real: the writers and the service's filter. Modelled:
 * Hindsight (`test/hindsight-model.ts`). Expected: `test/memory-policy.ts`.
 */

import * as R from "remeda";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import type { MemoryProvider } from "../memory/provider.js";
import { expectOk } from "../test/assertions.js";
import { mockProvider } from "../test/factories.js";
import { observationTags, passesFilter, type TagFilter } from "../test/hindsight-model.js";
import { mayRead, type PolicyClass, type Reader } from "../test/memory-policy.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { drainItem, observerItem, type WrittenFact } from "../test/written-facts.js";
import {
  classifyPendingIds,
  loadPendingBatch,
  type ObserverFire,
  retainClassifiedPending,
} from "./evolution/drain-pending-memories.js";
import { MemoryNetworkSchema, MemoryTrustSchema } from "./evolution/memory-extraction-schema.js";
import type { MemoryOrigin } from "./memory-tags.js";
import { createService, type Service } from "./service.js";
import { DrizzleAgentStore } from "./store/index.js";
import { pendingMemorySource } from "./store/schema.js";

const CLASSES: ReadonlyArray<PolicyClass> = [
  { name: "open", restricted: false },
  { name: "sealed", restricted: true },
];
const COMPARTMENTS = ["personal", "work"];
const TRUSTS = MemoryTrustSchema.options;
const SPEAKERS = [null, ...CLASSES.map((c) => c.name)];

function nonEmptySubsets<T>(items: ReadonlyArray<T>): T[][] {
  return R.range(1, 1 << items.length).map((mask) =>
    items.filter((_, i) => (mask & (1 << i)) !== 0),
  );
}

const FACTS: ReadonlyArray<WrittenFact> = MemoryNetworkSchema.options.flatMap((network) =>
  COMPARTMENTS.flatMap((compartment) =>
    TRUSTS.flatMap((trust) =>
      SPEAKERS.map((profileClass) => ({
        id: `${network}-${compartment}-${trust}-${profileClass}`,
        text: "a fact",
        network,
        compartment,
        trust,
        profileClass,
      })),
    ),
  ),
);

const SCOPES: ReadonlyArray<Reader["scope"]> = [
  null,
  ...nonEmptySubsets(COMPARTMENTS).flatMap((compartments) =>
    nonEmptySubsets(TRUSTS).flatMap((trust) => [
      { compartments, trust },
      // `gone`: a grant that outlived its class.
      ...nonEmptySubsets([...CLASSES.map((c) => c.name), "gone"]).map((profileClasses) => ({
        compartments,
        trust,
        profileClasses,
      })),
    ]),
  ),
];
const READERS: ReadonlyArray<Reader> = SCOPES.flatMap((scope) =>
  SPEAKERS.map((speakerClass) => ({ scope, speakerClass })),
);

/** Filters a tool, a skill or the model may pass; none widens what the reader sees. */
const CALLER_FILTERS: ReadonlyArray<TagFilter> = [
  { tags: ["profile_class:sealed"], tagsMatch: "any" },
  { tagGroups: [{ or: [{ tags: ["profile_class:sealed", "origin:unclassed"], match: "any" }] }] },
];

/** The filter a reader's call reaches Hindsight with. */
async function sentFilter(
  reader: Reader,
  via: "recall" | "reflect",
  caller: TagFilter | undefined,
): Promise<TagFilter> {
  let sent: TagFilter = {};
  const memory = mock<MemoryProvider>({
    recall: async (_bankId, _query, options) => {
      sent = options ?? {};
      return { memories: [] };
    },
    reflect: async (_bankId, _query, options) => {
      sent = options ?? {};
      return { answer: "" };
    },
  });
  const service = createService(
    memory,
    "bank",
    [reader],
    CLASSES,
    mock<Service["files"]>(),
    mock<Service["coreMemory"]>(),
    async () => {
      throw new Error("no staging here");
    },
  );
  await service.memory[via]("query", caller);
  return sent;
}

describe.each([
  ...pendingMemorySource.enumValues.map((source) => ({
    writer: `the drain (${source})`,
    write: async (fact: WrittenFact) => drainItem(fact, source),
  })),
  { writer: "the Observer", write: observerItem },
])("facts $writer writes", ({ write }) => {
  let rows: ReadonlyArray<{
    fact: WrittenFact;
    tags: ReadonlyArray<string>;
    observations: ReadonlyArray<ReadonlyArray<string>>;
    scopes: string | undefined;
  }>;

  beforeAll(async () => {
    rows = await Promise.all(
      FACTS.map(async (fact) => {
        const item = await write(fact);
        return {
          fact,
          tags: item.tags ?? [],
          observations: observationTags(item.tags ?? [], item.observationScopes),
          scopes: item.observationScopes,
        };
      }),
    );
  });

  it("carry exactly their labels and ask for observations with every tag", () => {
    for (const { fact, tags, scopes } of rows) {
      expect(tags).toEqual([
        `network:${fact.network}`,
        `compartment:${fact.compartment}`,
        `trust:${fact.trust}`,
        fact.profileClass === null ? "origin:unclassed" : `profile_class:${fact.profileClass}`,
      ]);
      expect(scopes).toBe("combined");
    }
  });

  it.each(["recall", "reflect"] as const)(
    "reach exactly the readers allowed them through %s, as facts and as observations",
    async (via) => {
      const wrong: string[] = [];
      for (const reader of READERS) {
        const filter = await sentFilter(reader, via, undefined);
        for (const { fact, tags, observations } of rows) {
          const allowed = mayRead(reader, { ...fact, origins: [fact.profileClass] }, CLASSES);
          if (
            passesFilter(filter, tags) !== allowed ||
            observations.some((o) => passesFilter(filter, o) !== allowed)
          ) {
            wrong.push(`${JSON.stringify(reader)} and ${fact.id}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it.each(["recall", "reflect"] as const)(
    "stay hidden from the others whatever filter a %s caller passes",
    async (via) => {
      const leaked: string[] = [];
      for (const reader of READERS) {
        for (const caller of CALLER_FILTERS) {
          const filter = await sentFilter(reader, via, caller);
          for (const { fact, tags, observations } of rows) {
            if (mayRead(reader, { ...fact, origins: [fact.profileClass] }, CLASSES)) continue;
            if ([tags, ...observations].some((t) => passesFilter(filter, t))) {
              leaked.push(`${JSON.stringify(reader)} and ${fact.id}`);
            }
          }
        }
      }
      expect(leaked).toEqual([]);
    },
  );
});

describe("facts no writer makes", () => {
  const labels = { compartment: "personal", trust: "first-party" };
  const tags = ["network:world", "compartment:personal", "trust:first-party"];
  const rows: ReadonlyArray<{
    row: string;
    origins: ReadonlyArray<string | null>;
    tags: ReadonlyArray<string>;
  }> = [
    { row: "no tag at all", origins: [], tags: [] },
    { row: "no origin", origins: [], tags },
    { row: "an origin nobody writes", origins: ["none"], tags: [...tags, "origin:none"] },
    { row: "a deleted class", origins: ["gone"], tags: [...tags, "profile_class:gone"] },
    {
      row: "an open and a restricted class",
      origins: ["open", "sealed"],
      tags: [...tags, "profile_class:open", "profile_class:sealed"],
    },
    {
      row: "no class and a restricted class",
      origins: [null, "sealed"],
      tags: [...tags, "origin:unclassed", "profile_class:sealed"],
    },
  ];

  it.each(rows)("stay hidden from every reader not cleared for them: $row", async (row) => {
    const leaked: string[] = [];
    for (const reader of READERS) {
      if (mayRead(reader, { ...labels, origins: row.origins }, CLASSES)) continue;
      for (const via of ["recall", "reflect"] as const) {
        for (const caller of [undefined, ...CALLER_FILTERS]) {
          const filter = await sentFilter(reader, via, caller);
          if (passesFilter(filter, row.tags)) leaked.push(`${JSON.stringify(reader)} by ${via}`);
        }
      }
    }
    expect(leaked).toEqual([]);
  });

  // The registry doesn't name a deleted class, so no filter can. Only facts
  // older than the one-origin rule carry two.
  it("can't be told apart by a deleted class beside an origin the reader may read", async () => {
    const filter = await sentFilter({ scope: null, speakerClass: null }, "recall", undefined);
    expect(passesFilter(filter, [...tags, "profile_class:open", "profile_class:gone"])).toBe(true);
    expect(passesFilter(filter, [...tags, "profile_class:gone"])).toBe(false);
  });

  it("reach the restricted class's own profile when they carry its class", async () => {
    const filter = await sentFilter({ scope: null, speakerClass: "sealed" }, "recall", undefined);
    expect(passesFilter(filter, [...tags, "origin:unclassed", "profile_class:sealed"])).toBe(true);
  });
});

describe("a staged fact, once its profile changed or went", () => {
  const labels = { network: "world", compartment: "personal", trust: "first-party" };
  const store = new DrizzleAgentStore();
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ db, tx, close } = await createTestDatabase());
  });
  afterEach(() => truncateAll(db));
  afterAll(() => close());

  async function persona(userId: string, name: string, profileClass: string | null) {
    return tx(async (trx) => {
      const profile = await store
        .createProfile(trx, { userId, name, basePrompt: "", model: "m", toolSet: [] })
        .then(expectOk);
      if (profileClass !== null) {
        await store
          .createProfileClass(trx, { userId, name: profileClass, description: "d" })
          .then(expectOk);
        await store.setProfileClassRestricted(trx, userId, profileClass, true);
        await store.setProfileClass(trx, profile.id, profileClass).then(expectOk);
      }
      return profile.id;
    });
  }

  /**
   * Drain what the user has staged, by the Observer's own steps; the tags each
   * fact reached Hindsight with, by its text.
   */
  async function drained(userId: string, profileId: string) {
    const retained = new Map<string, ReadonlyArray<string>>();
    const fire: ObserverFire = {
      conversationId: "conversation",
      userId,
      profileId,
      seesUserRules: true,
    };
    const { pending } = await loadPendingBatch(fire, undefined, { runInTx: tx, store });
    const { classified } = await classifyPendingIds(
      {
        provider: mockProvider({
          chat: async () => ({
            content: [{ type: "text", text: JSON.stringify(labels) }],
            stopReason: "end_turn",
            model: "m",
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        }),
        model: "m",
        customCompartments: [],
        fire,
        runInTx: tx,
        store,
      },
      { ids: pending.map((p) => p.id) },
    );
    const memory: Pick<MemoryProvider, "retainBatch"> = {
      retainBatch: async (_bankId, items) => {
        for (const item of items) retained.set(item.content, item.tags ?? []);
      },
    };
    await retainClassifiedPending({ runInTx: tx, store, memory }, { userId, rows: classified });
    return retained;
  }

  it("reaches those cleared for the class it was staged under, and nobody where that is unknown", async () => {
    const { id: userId } = await tx((trx) => store.createUser(trx));
    const plain = await persona(userId, "plain", null);
    const removed = await persona(userId, "removed", "sealed");
    const reassigned = await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: "reassigned",
          basePrompt: "",
          model: "m",
          toolSet: [],
        })
        .then(expectOk),
    );
    const stage = (content: string, profileId: string | null, origin: MemoryOrigin) =>
      tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId,
          origin,
          content,
          source: "live_retain",
        }),
      );
    await stage("known unclassed", plain, { kind: "unclassed" });
    await stage("of a deleted profile", removed, { kind: "class", name: "sealed" });
    await stage("of a profile unclassed since", reassigned.id, { kind: "class", name: "sealed" });
    await stage("of nobody known", plain, { kind: "unknown" });
    await tx((trx) => store.deleteProfile(trx, removed).then(expectOk));

    const retained = await drained(userId, plain);

    expect(retained.size).toBe(4);
    for (const reader of READERS) {
      const filter = await sentFilter(reader, "recall", undefined);
      const seen = [...retained].filter(([, tags]) => passesFilter(filter, tags));
      const reads = (origin: string | null) =>
        mayRead(reader, { ...labels, origins: [origin] }, CLASSES);
      expect(seen.map(([text]) => text).sort()).toEqual([
        ...(reads(null) ? ["known unclassed"] : []),
        ...(reads("sealed") ? ["of a deleted profile", "of a profile unclassed since"] : []),
      ]);
    }
    const [outsider, insider] = [null, "sealed"].map((speakerClass) => ({
      scope: null,
      speakerClass,
    }));
    expect(outsider && mayRead(outsider, { ...labels, origins: ["sealed"] }, CLASSES)).toBe(false);
    expect(insider && mayRead(insider, { ...labels, origins: ["sealed"] }, CLASSES)).toBe(true);
  });
});
