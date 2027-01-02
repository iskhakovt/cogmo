/**
 * A learned rule reaches only a profile that may be shown the words it was
 * learned from: in the prompt, the extraction's list, the merge and the memory
 * it binds. Rules are written by the Observer from real turns, over PGlite and
 * a scripted model; beside every profile that is refused stands one that isn't.
 */

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { mockProvider, mockResolver, mockTransportStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { loadConversationContext } from "../conversation/load-conversation-context.js";
import { admitsFirstParty } from "../core-memory/scope.js";
import { originOf, recordedOrigin } from "../memory-tags.js";
import { DrizzleAgentStore } from "../store/index.js";
import {
  evolutionEvents,
  messages,
  type ProfileMemoryScope,
  profiles,
  steeringRules,
} from "../store/schema.js";
import { consolidateRules } from "./consolidate-rules.js";
import { loadPendingBatch } from "./drain-pending-memories.js";
import { observerSteps, runObserver } from "./observer.js";
import { createObserverCalls, observerLog } from "./observer-function.js";
import { loadMemoryRuleBindings } from "./rule-access.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

/** `cleared` has no class and a grant for `sealed`; `thirdParty` stores nothing the user stated. */
const READERS = ["plain", "open", "sealed", "cleared", "thirdParty"] as const;
type ReaderName = (typeof READERS)[number];

const PROFILES: Record<
  ReaderName,
  { profileClass: string | null; memoryScope: ProfileMemoryScope | null }
> = {
  plain: { profileClass: null, memoryScope: null },
  open: { profileClass: "open", memoryScope: null },
  sealed: { profileClass: "sealed", memoryScope: null },
  cleared: {
    profileClass: null,
    memoryScope: { compartments: ["personal"], trust: ["first-party"], profileClasses: ["sealed"] },
  },
  thirdParty: {
    profileClass: null,
    memoryScope: { compartments: ["personal"], trust: ["any"] },
  },
};

const MAY_READ_SEALED: ReadonlyArray<ReaderName> = ["sealed", "cleared"];

let userId: string;
let ids: Record<ReaderName, string>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  userId = await seedUser();
  ids = {
    plain: await seedProfile("plain"),
    open: await seedProfile("open"),
    sealed: await seedProfile("sealed"),
    cleared: await seedProfile("cleared"),
    thirdParty: await seedProfile("thirdParty"),
  };
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function seedUser(): Promise<string> {
  return tx(async (trx) => {
    const { id } = await store.createUser(trx);
    for (const name of ["open", "sealed"]) {
      expectOk(await store.createProfileClass(trx, { userId: id, name, description: name }));
    }
    await store.setProfileClassRestricted(trx, id, "sealed", true);
    return id;
  });
}

async function seedProfile(name: ReaderName): Promise<string> {
  const [row] = await db
    .insert(profiles)
    .values({ userId, name, basePrompt: "", model: "m", toolSet: [], ...PROFILES[name] })
    .returning({ id: profiles.id });
  return expectDefined(row, name).id;
}

/** Answers each correction prompt with `correction`, and every merge with the whole group. */
function scriptedProvider(correction: Record<string, unknown> | null): LlmProvider {
  return mockProvider({
    chat: vi.fn<LlmProvider["chat"]>(async ({ system }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            system.includes("behavioral correction extractor")
              ? { corrections: correction === null ? [] : [correction] }
              : system.includes("memory extraction engine")
                ? { memories: [] }
                : {
                    groups: [
                      {
                        originalIds: ["R1", "R2"],
                        mergedRule: `Merged ${randomUUID()}`,
                        category: "style",
                      },
                    ],
                  },
          ),
        },
      ],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 1, outputTokens: 1 },
    })),
  });
}

/** Every system prompt the model was sent, which is where rules are listed. */
function promptsTo(provider: LlmProvider): string[] {
  return vi.mocked(provider.chat).mock.calls.map(([params]) => params.system);
}

/** One answered turn of the reader's, read by the Observer after `meanwhile` changed something. */
async function observeTurnOf(
  reader: ReaderName,
  provider: LlmProvider,
  meanwhile: () => Promise<unknown> = async () => {},
): Promise<void> {
  const profileId = ids[reader];
  const { id: conversationId } = await tx((trx) =>
    store.createConversation(trx, { userId, profileId, isPrivate: true }),
  );
  const cursor = randomUUID();
  await db.insert(messages).values(
    (["user", "assistant"] as const).map((role) => ({
      conversationId,
      role,
      content: [{ type: "text" as const, text: role === "user" ? "Do it my way." : "Fine." }],
      profileId,
      model: "m",
      lastInboundMessageId: cursor,
      firstInboundMessageId: null,
      outputTokens: -1,
      origin: recordedOrigin(originOf(PROFILES[reader].profileClass)),
    })),
  );
  await meanwhile();
  const steps = observerSteps(
    createObserverCalls({
      runInTx: tx,
      agentStore: store,
      transportStore: mockTransportStore(),
      resolveProvider: mockResolver(provider),
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      timezone: "Europe/London",
    }),
    (_step, err) => {
      throw err;
    },
  );
  await runObserver(
    { conversationId, chain: 0, triggeredBy: "idle", runId: randomUUID() },
    steps,
    async () => {},
    observerLog,
  );
}

const correction = (rule: string, matchedExistingRuleId?: string) => ({
  action: matchedExistingRuleId === undefined ? "new" : "reinforce",
  rule,
  category: "style",
  reasoning: "the user said so",
  evidence: "Do it my way.",
  ...(matchedExistingRuleId !== undefined && { matchedExistingRuleId }),
});

/** Has a turn of the reader's teach `rule`, then makes it live as a second turn would. */
async function learn(reader: ReaderName, rule: string): Promise<void> {
  await observeTurnOf(reader, scriptedProvider(correction(rule)));
  await db.update(steeringRules).set({ status: "live" }).where(eq(steeringRules.rule, rule));
}

/** The rules the reader's next turn has in its prompt. */
async function prompted(reader: ReaderName): Promise<string[]> {
  const profile = await tx((trx) => store.getProfile(trx, ids[reader]));
  const { rules } = await loadConversationContext(
    { runInTx: tx, agentStore: store },
    { userId, coreMemoryScope: { kind: "none" }, profile },
  );
  return rules.map((r) => r.rule).sort();
}

async function readersOf(rule: string): Promise<ReaderName[]> {
  const shown = await Promise.all(READERS.map(async (r) => (await prompted(r)).includes(rule)));
  return READERS.filter((_, i) => shown[i]);
}

async function setOrigin(rule: string, origin: string | null): Promise<void> {
  await db.update(steeringRules).set({ origin }).where(eq(steeringRules.rule, rule));
}

describe("the prompt", () => {
  it("has a restricted class's rule only where that class may be read", async () => {
    await learn("sealed", "From sealed");

    expect(await readersOf("From sealed")).toEqual(MAY_READ_SEALED);
  });

  it.each(["plain", "open", "cleared", "thirdParty"] as const)(
    "has a rule learned by %s everywhere",
    async (reader) => {
      await learn(reader, "Learned");

      expect(await readersOf("Learned")).toEqual(READERS);
    },
  );

  it("follows the class when it is restricted later, and when a profile leaves it", async () => {
    await learn("open", "From open");
    await tx((trx) => store.setProfileClassRestricted(trx, userId, "open", true));
    expect(await readersOf("From open")).toEqual(["open"]);

    await db.update(profiles).set({ profileClass: null }).where(eq(profiles.id, ids.open));
    expect(await readersOf("From open")).toEqual([]);
  });

  it("has a rule of unknown origin only where every restricted class may be read", async () => {
    await learn("plain", "Old");
    await setOrigin("Old", null);
    expect(await readersOf("Old")).toEqual(MAY_READ_SEALED);

    await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", false));
    expect(await readersOf("Old")).toEqual(READERS);
  });

  it("goes by an origin changed by hand from the next turn on", async () => {
    await learn("sealed", "Placed by hand");

    await setOrigin("Placed by hand", "origin:unclassed");
    expect(await readersOf("Placed by hand")).toEqual(READERS);

    await setOrigin("Placed by hand", "profile_class:sealed");
    expect(await readersOf("Placed by hand")).toEqual(MAY_READ_SEALED);
  });

  it("has no rule learned from another user, whose class may have the same name", async () => {
    await learn("sealed", "Sam's sealed");
    await learn("open", "Sam's open");
    const sams = userId;
    userId = await seedUser();

    expect(await readersOf("Sam's sealed")).toEqual([]);
    expect(await readersOf("Sam's open")).toEqual([]);

    userId = sams;
    expect(await readersOf("Sam's open")).toEqual(READERS);
  });
});

describe("the extraction", () => {
  it.each(["plain", "open", "cleared"] as const)(
    "doesn't list a restricted class's rule to a turn of %s, which learns its own",
    async (reader) => {
      await learn("sealed", "Shared words");
      await learn("open", "From open");
      const provider = scriptedProvider(correction("Shared words"));

      await observeTurnOf(reader, provider);

      const prompts = promptsTo(provider).join("\n");
      expect(prompts).toContain("From open");
      expect(prompts).not.toContain("Shared words");
      const rows = await db
        .select({ origin: steeringRules.origin, count: steeringRules.observationCount })
        .from(steeringRules)
        .where(eq(steeringRules.rule, "Shared words"))
        .orderBy(steeringRules.id);
      expect(rows).toEqual([
        { origin: "profile_class:sealed", count: 1 },
        { origin: recordedOrigin(originOf(PROFILES[reader].profileClass)), count: 1 },
      ]);
    },
  );

  it("reinforces either rule from a restricted class's turn, and each keeps its origin", async () => {
    await learn("sealed", "From sealed");
    await learn("open", "From open");
    const provider = scriptedProvider(correction("From open", "R1"));

    await observeTurnOf("sealed", provider);

    expect(promptsTo(provider).join("\n")).toContain("[R2] (style, all channels) From sealed");
    const rows = await db
      .select({
        rule: steeringRules.rule,
        origin: steeringRules.origin,
        count: steeringRules.observationCount,
      })
      .from(steeringRules)
      .orderBy(steeringRules.id);
    expect(rows).toEqual([
      { rule: "From sealed", origin: "profile_class:sealed", count: 1 },
      { rule: "From open", origin: "profile_class:open", count: 2 },
    ]);
  });

  it("matches a turn of a class its profile has left against no rule of that class", async () => {
    await learn("sealed", "From sealed");
    await learn("open", "From open");
    const provider = scriptedProvider(null);

    await observeTurnOf("sealed", provider, () =>
      db.update(profiles).set({ profileClass: null }).where(eq(profiles.id, ids.sealed)),
    );

    const prompts = promptsTo(provider).join("\n");
    expect(prompts).toContain("From open");
    expect(prompts).not.toContain("From sealed");
  });

  it("lists the rules of unknown origin to a turn of unknown origin, where its profile may be shown them", async () => {
    await learn("sealed", "Old");
    await setOrigin("Old", null);
    const unrecorded = () => db.update(messages).set({ origin: null });
    const cleared = scriptedProvider(null);
    const plain = scriptedProvider(null);

    await observeTurnOf("cleared", cleared, unrecorded);
    await observeTurnOf("plain", plain, unrecorded);

    expect(promptsTo(cleared).join("\n")).toContain("Old");
    expect(promptsTo(plain).join("\n")).not.toContain("Old");
  });

  it("records counts, not a rule's words, in the event /learned and the web show", async () => {
    await learn("sealed", "From sealed");

    const events = await db.select({ payload: evolutionEvents.payload }).from(evolutionEvents);
    expect(events).not.toEqual([]);
    expect(JSON.stringify(events)).not.toContain("From sealed");
  });
});

describe("the merge", () => {
  beforeEach(async () => {
    for (const reader of ["open", "sealed"] as const) {
      await learn(reader, `First ${reader}`);
      await learn(reader, `Second ${reader}`);
    }
  });

  const merge = (reader: ReaderName, provider: LlmProvider) =>
    consolidateRules(
      { profileId: ids[reader], userId },
      { provider, model: "m", runInTx: tx, store },
    );

  it.each(["plain", "open", "thirdParty"] as const)(
    "sends a fire of %s no rule of a restricted class",
    async (reader) => {
      const provider = scriptedProvider(null);

      expect(await merge(reader, provider)).toEqual({ mergedGroups: 1, rulesRemoved: 1 });

      const prompts = promptsTo(provider).join("\n");
      expect(prompts).toContain("First open");
      expect(prompts).not.toContain("sealed");
    },
  );

  it.each(MAY_READ_SEALED)("never mixes origins for %s, which reads both", async (reader) => {
    const provider = scriptedProvider(null);

    expect(await merge(reader, provider)).toEqual({ mergedGroups: 2, rulesRemoved: 2 });

    const prompts = promptsTo(provider);
    expect(prompts).toHaveLength(2);
    expect(prompts.filter((p) => p.includes("open") && p.includes("sealed"))).toEqual([]);
    const rows = await db
      .select({ origin: steeringRules.origin, userId: steeringRules.userId })
      .from(steeringRules);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { origin: "profile_class:open", userId },
        { origin: "profile_class:sealed", userId },
      ]),
    );
  });

  it("is due by every live rule the fire's profile may be shown, its turn's own class or not", async () => {
    // Four live already, two of them sealed.
    await db.insert(steeringRules).values(
      Array.from({ length: 17 }, (_, i) => ({
        rule: `Filler ${i}`,
        category: "style",
        status: "live" as const,
        source: "correction" as const,
        priority: 100,
        observationCount: 2,
        profileId: null,
        channelType: null,
        userId,
        origin: "profile_class:open",
      })),
    );
    const merges = async (reader: ReaderName) => {
      const provider = scriptedProvider(null);
      await observeTurnOf(reader, provider);
      return promptsTo(provider).filter((p) => p.includes("consolidat")).length;
    };

    expect(await merges("plain")).toBe(0);
    expect(await merges("cleared")).toBe(2);
  });

  it("is refused by the store for a group of two origins", async () => {
    const rows = await db.select().from(steeringRules);
    const firsts = rows.filter((r) => r.rule.startsWith("First"));

    const merged = await tx((trx) =>
      store.replaceRules(trx, {
        oldIds: firsts.map((r) => r.id),
        newRule: {
          rule: "Merged",
          category: "style",
          profileId: null,
          userId,
          origin: "profile_class:open",
          channelType: null,
          priority: 100,
          observationCount: 2,
        },
      }),
    );

    expect(merged._unsafeUnwrapErr()).toEqual({ kind: "rule_group_changed", deleted: 1 });
    expect(await db.select().from(steeringRules)).toEqual(rows);
  });
});

describe("a learned memory rule", () => {
  it("leaves the staged rows it binds to a fire of a profile that may be shown it", async () => {
    await learn("sealed", "Don't save sealed things");
    await db.update(steeringRules).set({ category: "memory" });
    const stage = (name: ReaderName) =>
      tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: ids[name],
          origin: originOf(PROFILES[name].profileClass),
          content: "a fact",
          source: "live_retain",
        }),
      );
    const { id: bound } = await stage("sealed");
    const { id: unbound } = await stage("thirdParty");
    const { id: conversationId } = await tx((trx) =>
      store.createConversation(trx, { userId, profileId: ids.plain, isPrivate: true }),
    );

    const taken = await Promise.all(
      READERS.map(async (reader) => {
        const seesUserRules = admitsFirstParty(PROFILES[reader]);
        const fire = { conversationId, userId, profileId: ids[reader], seesUserRules };
        const batch = await loadPendingBatch(fire, 100, { runInTx: tx, store });
        return [reader, batch.pending.map((p) => p.id), batch.deferredToFirstParty];
      }),
    );

    expect(taken).toEqual(
      READERS.map((r) =>
        MAY_READ_SEALED.includes(r) ? [r, [bound, unbound], 0] : [r, [unbound], 1],
      ),
    );
  });

  it("binds what a profile stores only where it may be shown", async () => {
    await learn("sealed", "Don't save sealed things");
    await learn("open", "Don't save prices");
    await db.update(steeringRules).set({ category: "memory" });

    const bindings = await tx((trx) =>
      loadMemoryRuleBindings(trx, store, { userId, profileIds: Object.values(ids) }),
    );

    const bound = READERS.map((r) => [
      r,
      bindings(ids[r])
        .map((rule) => rule.rule)
        .sort(),
    ]);
    expect(Object.fromEntries(bound)).toEqual({
      plain: ["Don't save prices"],
      open: ["Don't save prices"],
      thirdParty: ["Don't save prices"],
      sealed: ["Don't save prices", "Don't save sealed things"],
      cleared: ["Don't save prices", "Don't save sealed things"],
    });
  });
});
