/**
 * `DrizzleSteeringRuleStore`: who sees a rule, setting and retiring an
 * instruction (design/evolution.md → Explicit Instructions), the review list,
 * and the learned-rule paths — extraction, promotion, contradiction and
 * consolidation — including those that skip a retired row.
 */

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { ruleScope } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleConversationStore } from "./conversations.js";
import { DrizzleProfileStore } from "./profiles.js";
import {
  messages,
  type SteeringRuleSourceValue,
  type SteeringRuleStatusValue,
  steeringRules,
  users,
} from "./schema.js";
import {
  DrizzleSteeringRuleStore,
  INSTRUCTION_RULE_LIMIT,
  type InstructionRuleRow,
  type MemoryRule,
  memoryRulesFor,
  type RuleScope,
  type SetInstructionRuleResult,
  type UpsertCorrectionResult,
} from "./steering-rules.js";
import { DrizzleUserStore } from "./users.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleSteeringRuleStore();
const userStore = new DrizzleUserStore();
const profileStore = new DrizzleProfileStore();
const conversationStore = new DrizzleConversationStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** Whoever the learned rules come from, where a test isn't about it. */
const LEARNER = "01900000-0000-7000-8000-00000000000a";

beforeEach(async () => {
  await db.insert(users).values({ id: LEARNER });
});

async function seedUser(): Promise<string> {
  return (await tx((trx) => userStore.createUser(trx))).id;
}

async function seedProfile(name = "main"): Promise<string> {
  return (
    await tx((trx) =>
      profileStore
        .createProfile(trx, { userId: null, name, basePrompt: "", model: "m", toolSet: [] })
        .then(expectOk),
    )
  ).id;
}

interface RowParams {
  rule: string;
  source: SteeringRuleSourceValue;
  /** The status the row is in; live unless given. */
  status?: SteeringRuleStatusValue;
  /** When a retired row was retired; now unless given. */
  retiredAt?: Date;
  userId?: string | null;
  profileId?: string | null;
  channelType?: string | null;
  category?: string;
  priority?: number;
  observationCount?: number;
}

/** A row written past the store, as an operator, seeding or the Observer left it. */
async function row(params: RowParams): Promise<string> {
  const instruction = params.source === "instruction";
  const [inserted] = await db
    .insert(steeringRules)
    .values({
      rule: params.rule,
      category: params.category ?? "style",
      status: params.status ?? "live",
      source: params.source,
      priority: params.priority ?? 100,
      observationCount: params.observationCount ?? 2,
      profileId: params.profileId ?? null,
      channelType: params.channelType ?? null,
      userId: instruction ? expectDefined(params.userId, "instruction user") : null,
      quote: instruction ? `quoted: ${params.rule}` : null,
      retractedAt: params.status === "retired" ? (params.retiredAt ?? new Date()) : null,
      retiredReason: params.status === "retired" ? "removed_by_user" : null,
    })
    .returning({ id: steeringRules.id });
  return expectDefined(inserted, params.rule).id;
}

async function stateOf(id: string): Promise<SteeringRuleStatusValue> {
  const [state] = await db
    .select({ status: steeringRules.status })
    .from(steeringRules)
    .where(eq(steeringRules.id, id));
  return expectDefined(state, id).status;
}

async function reasonOf(id: string) {
  const [state] = await db
    .select({
      retiredReason: steeringRules.retiredReason,
      contradictedIn: steeringRules.contradictedInTurnId,
    })
    .from(steeringRules)
    .where(eq(steeringRules.id, id));
  return expectDefined(state, id);
}

function set(params: {
  rule: string;
  userId: string;
  profileId?: string | null;
  channelType?: string | null;
}) {
  return tx((trx) =>
    store.setInstructionRule(trx, {
      rule: params.rule,
      category: "style",
      userId: params.userId,
      profileId: params.profileId ?? null,
      channelType: params.channelType ?? null,
      quote: `please: ${params.rule}`,
    }),
  );
}

/** Narrow a set's result to a rule it wrote. */
function assertNew(result: SetInstructionRuleResult): asserts result is InstructionRuleRow {
  if (result.kind !== "new") throw new Error(`expected a new rule, got ${result.kind}`);
}

/** Narrow a correction's result to one that names the rule it wrote or counted. */
function applied(result: UpsertCorrectionResult): Extract<UpsertCorrectionResult, { id: string }> {
  if (result.kind === "stale") throw new Error("expected an applied correction, got stale");
  return result;
}

async function rendered(scope: { profileId: string; userId: string | null }) {
  return (
    await tx((trx) => store.getActiveRules(trx, ruleScope(scope.profileId, scope.userId)))
  ).map((r) => r.rule);
}

describe("getActiveRules", () => {
  it("lists a live rule first among its equals once it is stated again", async () => {
    const profileId = await seedProfile();
    const older = await row({ rule: "older", source: "correction" });
    await row({ rule: "newer", source: "correction" });
    const before = await rendered({ profileId, userId: null });

    await tx((trx) =>
      store.upsertCorrection(trx, {
        userId: LEARNER,
        origin: { kind: "unclassed" },
        saidAt: new Date(Date.now() + 60_000),
        rule: "older",
        category: "style",
        profileId: null,
        existingRuleId: older,
      }),
    );

    expect(before).toEqual(["newer", "older"]);
    expect(await rendered({ profileId, userId: null })).toEqual(["older", "newer"]);
  });

  it("renders the conversation user's instruction rules and no other user's", async () => {
    const profileId = await seedProfile();
    const userId = await seedUser();
    const otherUserId = await seedUser();
    await row({ rule: "Mine", source: "instruction", userId });
    await row({ rule: "Theirs", source: "instruction", userId: otherUserId });
    await row({ rule: "Learned", source: "correction" });

    expect((await rendered({ profileId, userId })).sort()).toEqual(["Learned", "Mine"]);
    expect((await rendered({ profileId, userId: otherUserId })).sort()).toEqual([
      "Learned",
      "Theirs",
    ]);
  });

  it("renders no instruction rule for a scope that withholds them", async () => {
    const profileId = await seedProfile();
    const userId = await seedUser();
    await row({ rule: "Mine", source: "instruction", userId });
    await row({ rule: "Operator", source: "manual", observationCount: 0 });

    expect(await rendered({ profileId, userId: null })).toEqual(["Operator"]);
  });

  it("lists the newest first on equal scope and priority", async () => {
    const profileId = await seedProfile();
    await row({ rule: "Older", source: "correction" });
    await row({ rule: "Newer", source: "correction" });
    await row({ rule: "Default, older", source: "seed", priority: 50, channelType: "telegram" });
    await row({ rule: "Default, newer", source: "seed", priority: 50, channelType: "telegram" });

    expect(await rendered({ profileId, userId: null })).toEqual([
      "Default, newer",
      "Default, older",
      "Newer",
      "Older",
    ]);
  });

  it("never renders a retired rule", async () => {
    const profileId = await seedProfile();
    const userId = await seedUser();
    await row({ rule: "Retired instruction", source: "instruction", userId, status: "retired" });
    await row({ rule: "Retired learned", source: "correction", status: "retired" });

    expect(await rendered({ profileId, userId })).toEqual([]);
  });
});

describe("setInstructionRule", () => {
  it("writes a live instruction rule for the user and scope", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();

    const result = await set({
      rule: "No bullet points.",
      userId,
      profileId,
      channelType: "telegram",
    });

    assertNew(result);
    const [written] = await db.select().from(steeringRules).where(eq(steeringRules.id, result.id));
    expect(written).toMatchObject({
      rule: "No bullet points.",
      category: "style",
      source: "instruction",
      status: "live",
      priority: 100,
      observationCount: 1,
      userId,
      profileId,
      channelType: "telegram",
      quote: "please: No bullet points.",
      retractedAt: null,
      createdAt: result.createdAt,
    });
  });

  it("is idempotent: a second set returns the first row", async () => {
    const userId = await seedUser();

    const first = await set({ rule: "No bullet points.", userId });
    const second = await set({ rule: "No bullet points.", userId });

    assertNew(first);
    expect(second).toEqual({ kind: "existing", id: first.id, createdAt: first.createdAt });
    expect(await db.select().from(steeringRules)).toHaveLength(1);
  });

  it("meets the unique index on normalized text, so a respelled set returns the live row", async () => {
    const userId = await seedUser();

    const first = await set({ rule: "No bullet points.", userId });
    const respelled = await set({ rule: "  no BULLET\n points. ", userId });

    assertNew(first);
    expect(respelled).toMatchObject({ kind: "existing", id: first.id });
  });

  it("keeps one row per scope and per user", async () => {
    const userId = await seedUser();
    const otherUserId = await seedUser();
    const profileId = await seedProfile();

    const kinds = [
      await set({ rule: "Be brief.", userId }),
      await set({ rule: "Be brief.", userId, channelType: "telegram" }),
      await set({ rule: "Be brief.", userId, profileId }),
      await set({ rule: "Be brief.", userId: otherUserId }),
    ].map((r) => r.kind);

    expect(kinds).toEqual(["new", "new", "new", "new"]);
  });

  it("sets a rule again after it was retired", async () => {
    const userId = await seedUser();
    const retired = await row({
      rule: "Be brief.",
      source: "instruction",
      userId,
      status: "retired",
    });

    const result = await set({ rule: "Be brief.", userId });

    assertNew(result);
    expect(result.id).not.toBe(retired);
  });

  it("retires a learned rule with the same text and scope, live or learning", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    const active = await row({ rule: "no emoji", source: "correction" });
    const learning = await row({
      rule: "No  emoji",
      source: "correction",
      status: "learning",
      observationCount: 1,
    });
    const merged = await row({ rule: "No emoji", source: "evolution" });
    const otherChannel = await row({
      rule: "No emoji",
      source: "correction",
      channelType: "telegram",
    });
    const otherProfile = await row({ rule: "No emoji", source: "correction", profileId });
    const operator = await row({ rule: "No emoji", source: "manual", observationCount: 0 });

    await set({ rule: "No emoji", userId });

    expect({
      active: await stateOf(active),
      learning: await stateOf(learning),
      merged: await stateOf(merged),
      otherChannel: await stateOf(otherChannel),
      otherProfile: await stateOf(otherProfile),
      operator: await stateOf(operator),
    }).toEqual({
      active: "retired",
      learning: "retired",
      merged: "retired",
      otherChannel: "live",
      otherProfile: "live",
      operator: "live",
    });
    expect(await reasonOf(learning)).toEqual({ retiredReason: "superseded", contradictedIn: null });
  });

  describe("the limit", () => {
    /** `count` live instruction rules for the user, the first in a restricted persona on Telegram. */
    async function fill(userId: string, count: number): Promise<void> {
      const profileId = await seedProfile("restricted");
      for (let i = 0; i < count; i++) {
        await set({
          rule: `Rule ${i}`,
          userId,
          ...(i === 0 && { profileId, channelType: "telegram" }),
        });
      }
    }

    it("writes nothing at the limit, counting only the user's live instruction rules", async () => {
      const userId = await seedUser();
      const otherUserId = await seedUser();
      await fill(userId, INSTRUCTION_RULE_LIMIT - 1);
      await row({ rule: "Retired", source: "instruction", userId, status: "retired" });
      await row({ rule: "Theirs", source: "instruction", userId: otherUserId });
      await row({ rule: "Learned", source: "correction" });

      expect(await set({ rule: "Last", userId })).toMatchObject({ kind: "new" });
      expect(await set({ rule: "Past it", userId })).toEqual({
        kind: "at_limit",
        live: INSTRUCTION_RULE_LIMIT,
      });
      expect(
        await db.select().from(steeringRules).where(eq(steeringRules.rule, "Past it")),
      ).toEqual([]);
    });

    it("still answers a set of a rule the user holds", async () => {
      const userId = await seedUser();
      const first = await set({ rule: "One", userId });
      await fill(userId, INSTRUCTION_RULE_LIMIT - 1);

      assertNew(first);
      expect(await set({ rule: " one ", userId })).toEqual({
        kind: "existing",
        id: first.id,
        createdAt: first.createdAt,
      });
    });

    it("answers the same text in another scope, another user's or a retired one with the limit", async () => {
      const userId = await seedUser();
      const otherUserId = await seedUser();
      await fill(userId, INSTRUCTION_RULE_LIMIT - 1);
      await set({ rule: "On Telegram", userId, channelType: "telegram" });
      await row({ rule: "Theirs", source: "instruction", userId: otherUserId });
      await row({ rule: "Withdrawn", source: "instruction", userId, status: "retired" });
      const atLimit = { kind: "at_limit", live: INSTRUCTION_RULE_LIMIT };

      expect(await set({ rule: "On Telegram", userId })).toEqual(atLimit);
      expect(await set({ rule: "Theirs", userId })).toEqual(atLimit);
      expect(await set({ rule: "Withdrawn", userId })).toEqual(atLimit);
    });

    it("retires a learned twin of a rule the user holds", async () => {
      const userId = await seedUser();
      await set({ rule: "No emoji", userId });
      await fill(userId, INSTRUCTION_RULE_LIMIT - 1);
      const twin = await row({ rule: "No emoji", source: "correction" });

      expect(await set({ rule: "No emoji", userId })).toMatchObject({ kind: "existing" });
      expect(await stateOf(twin)).toBe("retired");
    });

    it("leaves a learned twin live when the set is refused", async () => {
      const userId = await seedUser();
      await fill(userId, INSTRUCTION_RULE_LIMIT);
      const twin = await row({ rule: "No emoji", source: "correction" });

      expect(await set({ rule: "No emoji", userId })).toMatchObject({ kind: "at_limit" });
      expect(await stateOf(twin)).toBe("live");
    });
  });

  it("retires a learned twin of a rule already set", async () => {
    const userId = await seedUser();
    await set({ rule: "No emoji", userId });
    const twin = await row({ rule: "No emoji", source: "evolution" });

    expect(await set({ rule: "No emoji", userId })).toMatchObject({ kind: "existing" });
    expect(await stateOf(twin)).toBe("retired");
  });

  it("keeps an already retired learned twin's retirement time and reason", async () => {
    const userId = await seedUser();
    const retiredAt = new Date("2026-01-01T00:00:00Z");
    const twin = await row({
      rule: "No emoji",
      source: "correction",
      status: "retired",
      retiredAt,
    });

    await set({ rule: "No emoji", userId });

    const [after] = await db
      .select({ retractedAt: steeringRules.retractedAt })
      .from(steeringRules)
      .where(eq(steeringRules.id, twin));
    expect(after?.retractedAt).toEqual(retiredAt);
    expect(await reasonOf(twin)).toEqual({
      retiredReason: "removed_by_user",
      contradictedIn: null,
    });
  });

  it("rejects an empty channel type, which the index can't tell from every channel", async () => {
    const userId = await seedUser();
    await set({ rule: "No emoji", userId });

    await expect(set({ rule: "No emoji", userId, channelType: "" })).rejects.toThrow(
      /channel type/,
    );
  });

  it("goes when its user is deleted", async () => {
    const userId = await seedUser();
    await set({ rule: "No emoji", userId });

    await db.delete(users).where(eq(users.id, userId));

    expect(await db.select().from(steeringRules)).toEqual([]);
  });
});

describe("retireRulesByText", () => {
  function retire(params: {
    text: string;
    userId: string;
    profileId: string;
    restricted?: boolean;
  }) {
    return tx((trx) =>
      store.retireRulesByText(trx, {
        text: params.text,
        scope: ruleScope(params.profileId, params.userId),
        restricted: params.restricted ?? false,
      }),
    );
  }

  it("retires every visible live match of a removable source, whatever its spelling or scope", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    const instruction = await row({ rule: "No emoji.", source: "instruction", userId });
    const onTelegram = await row({
      rule: "no  EMOJI.",
      source: "instruction",
      userId,
      channelType: "telegram",
    });
    const learned = await row({ rule: "No emoji.", source: "correction", profileId });
    const merged = await row({ rule: "No emoji.", source: "evolution" });

    const result = await retire({ text: " No emoji. ", userId, profileId });

    expect(result.retired.map((r) => r.id).sort()).toEqual(
      [instruction, onTelegram, learned, merged].sort(),
    );
    expect(result.alreadyRetired).toEqual([]);
    expect(result.notRemovable).toEqual([]);
    for (const r of result.retired) {
      expect(r.retractedAt).toBeInstanceOf(Date);
      expect(await stateOf(r.id)).toBe("retired");
      expect(await reasonOf(r.id)).toEqual({
        retiredReason: "removed_by_user",
        contradictedIn: null,
      });
    }
    expect(await rendered({ profileId, userId })).toEqual([]);
  });

  it("is idempotent: a second retire changes nothing and finds what the first retired", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    const id = await row({ rule: "No emoji.", source: "instruction", userId });

    const first = await retire({ text: "No emoji.", userId, profileId });
    const second = await retire({ text: "No emoji.", userId, profileId });

    const retired = expectDefined(first.retired[0], "retired");
    expect(retired.id).toBe(id);
    expect(second).toEqual({ retired: [], alreadyRetired: [retired], notRemovable: [] });
  });

  it("can't retire an operator rule or a channel default", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    const operator = await row({ rule: "Avoid tables.", source: "manual", observationCount: 0 });
    const channelDefault = await row({
      rule: "Avoid tables.",
      source: "seed",
      priority: 50,
      observationCount: 0,
      channelType: "telegram",
    });

    const result = await retire({ text: "Avoid tables.", userId, profileId });

    expect(result.retired).toEqual([]);
    expect(result.alreadyRetired).toEqual([]);
    expect(result.notRemovable.map((r) => [r.id, r.source, r.retractedAt])).toEqual([
      [channelDefault, "seed", null],
      [operator, "manual", null],
    ]);
    expect([await stateOf(operator), await stateOf(channelDefault)]).toEqual(["live", "live"]);
  });

  it("leaves a rule still learning, another user's and another profile's", async () => {
    const userId = await seedUser();
    const otherUserId = await seedUser();
    const profileId = await seedProfile();
    const otherProfileId = await seedProfile("other");
    const learning = await row({
      rule: "No emoji.",
      source: "correction",
      status: "learning",
      observationCount: 1,
    });
    const theirs = await row({ rule: "No emoji.", source: "instruction", userId: otherUserId });
    const otherProfile = await row({
      rule: "No emoji.",
      source: "instruction",
      userId,
      profileId: otherProfileId,
    });

    const result = await retire({ text: "No emoji.", userId, profileId });

    expect(result).toEqual({ retired: [], alreadyRetired: [], notRemovable: [] });
    expect([await stateOf(learning), await stateOf(theirs), await stateOf(otherProfile)]).toEqual([
      "learning",
      "live",
      "live",
    ]);
  });

  it("in a restricted scope, retires only the rules scoped to the profile", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    const own = await row({ rule: "No emoji.", source: "instruction", userId, profileId });
    const wider = await row({ rule: "No emoji.", source: "instruction", userId });

    const result = await retire({ text: "No emoji.", userId, profileId, restricted: true });

    expect(result.retired.map((r) => r.id)).toEqual([own]);
    expect(result.alreadyRetired).toEqual([]);
    expect(result.notRemovable.map((r) => [r.id, r.profileId, r.retractedAt])).toEqual([
      [wider, null, null],
    ]);
  });
});

describe("listRules", () => {
  it("lists the live rules in render order, the learning ones, and the latest retired", async () => {
    const userId = await seedUser();
    const otherUserId = await seedUser();
    const profileId = await seedProfile();
    const otherProfileId = await seedProfile("other");
    await row({ rule: "Operator", source: "manual", observationCount: 0 });
    await row({ rule: "Mine", source: "instruction", userId });
    await row({ rule: "Theirs", source: "instruction", userId: otherUserId });
    await row({ rule: "Elsewhere", source: "instruction", userId, profileId: otherProfileId });
    await row({ rule: "Learned", source: "correction" });
    await row({ rule: "Learning", source: "correction", status: "learning", observationCount: 1 });
    await row({
      rule: "Learning elsewhere",
      source: "correction",
      status: "learning",
      observationCount: 1,
      profileId: otherProfileId,
    });
    await row({
      rule: "Switched off",
      source: "seed",
      status: "disabled",
      channelType: "telegram",
    });
    await row({
      rule: "Retired second",
      source: "correction",
      status: "retired",
      retiredAt: new Date(2_000),
    });
    await row({
      rule: "Retired first",
      source: "instruction",
      userId,
      status: "retired",
      retiredAt: new Date(1_000),
    });
    await row({
      rule: "Retired theirs",
      source: "instruction",
      userId: otherUserId,
      status: "retired",
    });

    const review = await tx((trx) => store.listRules(trx, ruleScope(profileId, userId)));

    expect(review.live.map((r) => [r.rule, r.section])).toEqual([
      ["Operator", "always"],
      ["Mine", "from_user"],
      ["Learned", "learned"],
    ]);
    expect(review.learning.map((r) => r.rule)).toEqual(["Learning"]);
    expect(review.retired.map((r) => r.rule)).toEqual(["Retired second", "Retired first"]);
    expect(expectDefined(review.live[1], "mine")).toMatchObject({
      source: "instruction",
      category: "style",
      profileId: null,
      channelType: null,
      observationCount: 2,
      quote: "quoted: Mine",
      retractedAt: null,
    });
  });

  it("lists the 20 most recently retired", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    for (let i = 0; i < 21; i++) {
      await row({ rule: `Retired ${i}`, source: "correction", status: "retired" });
    }

    const { retired } = await tx((trx) => store.listRules(trx, ruleScope(profileId, userId)));

    expect(retired).toHaveLength(20);
    expect(retired.map((r) => r.rule)).not.toContain("Retired 0");
  });
});

describe("the lifecycle status", () => {
  it("renders only live rules, whatever their source", async () => {
    const profileId = await seedProfile();
    const userId = await seedUser();
    await row({ rule: "Operator on", source: "manual", observationCount: 0 });
    await row({ rule: "Operator off", source: "manual", status: "disabled", observationCount: 0 });
    await row({ rule: "Default on", source: "seed", channelType: "telegram" });
    await row({ rule: "Default off", source: "seed", status: "disabled", channelType: "telegram" });
    await row({ rule: "Learned", source: "correction" });
    await row({ rule: "Learning", source: "correction", status: "learning", observationCount: 1 });
    await row({ rule: "Mine", source: "instruction", userId });
    await row({ rule: "Withdrawn", source: "instruction", userId, status: "retired" });

    expect((await rendered({ profileId, userId })).sort()).toEqual([
      "Default on",
      "Learned",
      "Mine",
      "Operator on",
    ]);
  });

  it("lists a disabled operator rule or channel default in no review list", async () => {
    const profileId = await seedProfile();
    const userId = await seedUser();
    const operator = await row({ rule: "Off", source: "manual", status: "disabled" });
    const channelDefault = await row({
      rule: "Off here",
      source: "seed",
      status: "disabled",
      channelType: "telegram",
    });

    const review = await tx((trx) => store.listRules(trx, ruleScope(profileId, userId)));

    const listed = [...review.live, ...review.learning, ...review.retired].map((r) => r.id);
    expect(listed).not.toContain(operator);
    expect(listed).not.toContain(channelDefault);
    expect([await stateOf(operator), await stateOf(channelDefault)]).toEqual([
      "disabled",
      "disabled",
    ]);
  });

  it("keeps a disabled rule disabled when its source changes: state is stored, not derived", async () => {
    const profileId = await seedProfile();
    const userId = await seedUser();
    const id = await row({ rule: "Off", source: "manual", status: "disabled" });

    // A learned rule can't be disabled, so the write is refused rather than
    // re-read as learning.
    await expect(
      db.update(steeringRules).set({ source: "correction" }).where(eq(steeringRules.id, id)),
    ).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/chk_steering_rules_lifecycle/) },
    });
    const review = await tx((trx) => store.listRules(trx, ruleScope(profileId, userId)));
    expect(review.learning).toEqual([]);
    expect(await stateOf(id)).toBe("disabled");
  });
});

describe("learned rules skip a retired row", () => {
  it("getCorrections lists none", async () => {
    const profileId = await seedProfile();
    await row({ rule: "Live", source: "correction" });
    await row({ rule: "Learning", source: "correction", status: "learning", observationCount: 1 });
    await row({ rule: "Retired", source: "correction", status: "retired" });
    await row({ rule: "Retired merge", source: "evolution", status: "retired" });

    const corrections = await tx((trx) => store.getCorrections(trx, ruleScope(profileId, null)));

    expect(corrections.map((c) => c.rule)).toEqual(["Live", "Learning"]);
  });

  it("upsertCorrection doesn't reinforce one, and reports it", async () => {
    const id = await row({
      rule: "Retired",
      source: "correction",
      status: "retired",
      observationCount: 1,
    });

    const result = await tx((trx) =>
      store.upsertCorrection(trx, {
        userId: LEARNER,
        origin: { kind: "unclassed" },
        saidAt: new Date(),
        rule: "Retired",
        category: "style",
        profileId: null,
        existingRuleId: id,
      }),
    );

    expect(result).toEqual({ kind: "stale" });
    const [after] = await db
      .select({ observationCount: steeringRules.observationCount })
      .from(steeringRules)
      .where(eq(steeringRules.id, id));
    expect(after?.observationCount).toBe(1);
    expect(await stateOf(id)).toBe("retired");
  });

  it("countLiveLearnedRules counts only live correction and evolution rules", async () => {
    const userId = await seedUser();
    const profileId = await seedProfile();
    await row({ rule: "Learned", source: "correction" });
    await row({ rule: "Merged", source: "evolution", profileId });
    await row({ rule: "Learning", source: "correction", status: "learning", observationCount: 1 });
    await row({ rule: "Retired", source: "correction", status: "retired" });
    await row({ rule: "Mine", source: "instruction", userId });
    await row({ rule: "Operator", source: "manual", observationCount: 0 });
    await row({ rule: "Default", source: "seed", channelType: "telegram" });

    expect(await tx((trx) => store.countLiveLearnedRules(trx, ruleScope(profileId, null)))).toBe(2);
  });

  describe("replaceRules", () => {
    const merged = {
      rule: "Merged",
      category: "style",
      profileId: null,
      channelType: null,
      priority: 100,
      observationCount: 4,
      userId: null,
      origin: null,
    };

    it("rolls back when a rule in the group was retired, and every row survives", async () => {
      const live = await row({ rule: "Live", source: "correction" });
      const retired = await row({ rule: "Retired", source: "correction", status: "retired" });

      // The caller's transaction commits; the store's savepoint carries the rollback.
      const attempt = await tx((trx) =>
        store.replaceRules(trx, { oldIds: [live, retired], newRule: merged }),
      );

      expect(attempt).toEqual(err({ kind: "rule_group_changed", deleted: 1 }));
      expect(
        (await db.select({ id: steeringRules.id }).from(steeringRules)).map((r) => r.id).sort(),
      ).toEqual([live, retired].sort());
      expect([await stateOf(live), await stateOf(retired)]).toEqual(["live", "retired"]);
    });

    it("rolls back on a group holding a rule that isn't learned", async () => {
      const userId = await seedUser();
      const live = await row({ rule: "Live", source: "correction" });
      const instruction = await row({ rule: "Mine", source: "instruction", userId });

      const attempt = await tx((trx) =>
        store.replaceRules(trx, { oldIds: [live, instruction], newRule: merged }),
      );
      expect(attempt.isErr()).toBe(true);
      expect(await db.select({ id: steeringRules.id }).from(steeringRules)).toHaveLength(2);
    });
  });
});

describe("the Observer's rule reads", () => {
  it("getInstructionRules lists the user's live instruction rules the profile sees", async () => {
    const userId = await seedUser();
    const otherUserId = await seedUser();
    const profileId = await seedProfile();
    const otherProfileId = await seedProfile("other");
    await row({ rule: "Everywhere", source: "instruction", userId });
    await row({ rule: "Here", source: "instruction", userId, profileId, channelType: "telegram" });
    await row({ rule: "Other persona", source: "instruction", userId, profileId: otherProfileId });
    await row({ rule: "Other user", source: "instruction", userId: otherUserId });
    await row({ rule: "Withdrawn", source: "instruction", userId, status: "retired" });
    await row({ rule: "Learned", source: "correction" });
    await row({ rule: "Operator", source: "manual", observationCount: 0 });

    const rules = await tx((trx) => store.getInstructionRules(trx, { profileId, userId }));

    expect(rules.map((r) => [r.rule, r.channelType, r.status])).toEqual([
      ["Everywhere", null, "live"],
      ["Here", "telegram", "live"],
    ]);
  });

  it("hasInstructionRule matches the user's live instruction rules on normalized text", async () => {
    const userId = await seedUser();
    const otherUserId = await seedUser();
    const profileId = await seedProfile();
    await row({ rule: "No bullet points", source: "instruction", userId });
    await row({ rule: "Mine withdrawn", source: "instruction", userId, status: "retired" });
    await row({ rule: "Theirs", source: "instruction", userId: otherUserId });
    await row({ rule: "Learned", source: "correction" });
    const has = (text: string) =>
      tx((trx) => store.hasInstructionRule(trx, { userId, text, profileId, channelType: null }));

    expect(await has("  no BULLET\n points ")).toBe(true);
    expect(await has("Mine withdrawn")).toBe(false);
    expect(await has("Theirs")).toBe(false);
    expect(await has("Learned")).toBe(false);
  });

  describe("wasRuleRetiredSince", () => {
    const BEFORE = new Date("2026-05-01T10:00:00Z");

    async function retiredSince({
      userId,
      profileId,
      ...rest
    }: {
      userId: string;
      profileId: string;
      text?: string;
      channelType?: string | null;
      since?: Date;
    }) {
      return tx((trx) =>
        store.wasRuleRetiredSince(trx, {
          text: "Use  EMOJI",
          channelType: null,
          since: BEFORE,
          ...rest,
          scope: ruleScope(profileId, userId),
        }),
      );
    }

    it("finds a rule the user withdrew after the turn, on normalized text", async () => {
      const [userId, profileId] = [await seedUser(), await seedProfile()];
      await set({ rule: "Use emoji", userId });
      expect(await retiredSince({ userId, profileId })).toBe(false);

      await tx((trx) =>
        store.retireRulesByText(trx, {
          text: "Use emoji",
          scope: ruleScope(profileId, userId),
          restricted: false,
        }),
      );

      expect(await retiredSince({ userId, profileId })).toBe(true);
      expect(await retiredSince({ userId, profileId, since: new Date() })).toBe(false);
      expect(await retiredSince({ userId, profileId, text: "Use tables" })).toBe(false);
      expect(await retiredSince({ userId, profileId, channelType: "telegram" })).toBe(false);
      expect(await retiredSince({ userId: await seedUser(), profileId })).toBe(false);
    });
  });

  describe("a learned rule of an origin", () => {
    const SEALED = { kind: "class", name: "sealed" } as const;

    async function seedSealed(userId: string): Promise<string> {
      return applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId,
            origin: SEALED,
            rule: "Use emoji",
            category: "style",
            profileId: null,
            saidAt: new Date("2026-05-01"),
          }),
        ),
      ).id;
    }

    async function scopes() {
      const profileId = await seedProfile();
      return {
        allowed: ruleScope(profileId, LEARNER),
        denied: ruleScope(profileId, LEARNER, (origin) => origin.kind !== "class"),
      };
    }

    it("is listed for review only to a scope that may be shown it, in every status", async () => {
      const { allowed, denied } = await scopes();
      const id = await seedSealed(LEARNER);
      for (const status of ["learning", "live", "retired"] as const) {
        const retired = status === "retired";
        await db.update(steeringRules).set({
          status,
          retractedAt: retired ? new Date() : null,
          retiredReason: retired ? "removed_by_user" : null,
        });

        const shown = await tx((trx) => store.listRules(trx, allowed));
        expect(shown[status].map((r) => r.id)).toEqual([id]);
        expect(await tx((trx) => store.listRules(trx, denied))).toEqual({
          live: [],
          learning: [],
          retired: [],
        });
      }
    });

    it("is retired, and counts as withdrawn, only in a scope that may be shown it", async () => {
      const { allowed, denied } = await scopes();
      const id = await seedSealed(LEARNER);
      await db.update(steeringRules).set({ status: "live" });
      const retire = (scope: RuleScope) =>
        tx((trx) => store.retireRulesByText(trx, { text: "Use emoji", scope, restricted: false }));
      const withdrawn = (scope: RuleScope) =>
        tx((trx) =>
          store.wasRuleRetiredSince(trx, {
            text: "Use emoji",
            channelType: null,
            since: new Date("2026-05-02"),
            scope,
          }),
        );

      expect(await retire(denied)).toEqual({ retired: [], alreadyRetired: [], notRemovable: [] });
      expect(await stateOf(id)).toBe("live");

      expect((await retire(allowed)).retired.map((r) => r.id)).toEqual([id]);
      expect(await withdrawn(allowed)).toBe(true);
      expect(await withdrawn(denied)).toBe(false);
      expect((await retire(denied)).alreadyRetired).toEqual([]);
    });

    it("is superseded by its user's instruction whatever its origin, and by no other user's", async () => {
      const other = await seedUser();
      const mine = await seedSealed(LEARNER);
      const theirs = await seedSealed(other);

      await set({ rule: "Use emoji", userId: LEARNER });

      expect(await stateOf(mine)).toBe("retired");
      expect(await stateOf(theirs)).toBe("learning");
    });
  });

  it("replaceRules dates the merged rule by the part stated last", async () => {
    const profileId = await seedProfile();
    const insert = async (rule: string, saidOn: string) =>
      applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            rule,
            category: "style",
            profileId: null,
            saidAt: new Date(saidOn),
          }),
        ),
      ).id;
    const oldIds = [
      await insert("Be brief", "2026-05-03"),
      await insert("Keep it short", "2026-05-01"),
    ];

    const merged = await tx((trx) =>
      store.replaceRules(trx, {
        oldIds,
        newRule: {
          rule: "Keep replies short",
          category: "style",
          priority: 100,
          observationCount: 2,
          profileId,
          userId: LEARNER,
          origin: "origin:unclassed",
          channelType: null,
        },
      }),
    );

    expect(merged.isOk()).toBe(true);
    const rows = await db.select({ statedAt: steeringRules.statedAt }).from(steeringRules);
    expect(rows).toEqual([{ statedAt: new Date("2026-05-03") }]);
  });

  describe("hasInstructionRule covers a correction's scope", () => {
    async function setup() {
      const userId = await seedUser();
      const profileId = await seedProfile();
      const otherProfileId = await seedProfile("other");
      const has = (text: string, scope: { profileId: string; channelType: string | null }) =>
        tx((trx) => store.hasInstructionRule(trx, { userId, text, ...scope }));
      return { userId, profileId, otherProfileId, has };
    }

    it("doesn't let a channel's rule cover another channel or every channel", async () => {
      const { userId, profileId, has } = await setup();
      await row({ rule: "No emojis", source: "instruction", userId, channelType: "telegram" });

      expect(await has("No emojis", { profileId, channelType: "telegram" })).toBe(true);
      expect(await has("No emojis", { profileId, channelType: "web" })).toBe(false);
      expect(await has("No emojis", { profileId, channelType: null })).toBe(false);
    });

    it("lets a rule on every channel cover a channel's correction", async () => {
      const { userId, profileId, has } = await setup();
      await row({ rule: "No emojis", source: "instruction", userId });

      expect(await has("No emojis", { profileId, channelType: "telegram" })).toBe(true);
      expect(await has("No emojis", { profileId, channelType: null })).toBe(true);
    });

    it("lets a persona's own rule cover a correction in its conversation, and only there", async () => {
      const { userId, profileId, otherProfileId, has } = await setup();
      await row({ rule: "Short replies", source: "instruction", userId, profileId });

      expect(await has("Short replies", { profileId, channelType: null })).toBe(true);
      expect(await has("Short replies", { profileId: otherProfileId, channelType: null })).toBe(
        false,
      );
    });
  });

  it("upsertCorrection reinforces an instruction rule without promoting it", async () => {
    const userId = await seedUser();
    const id = await row({ rule: "Mine", source: "instruction", userId, observationCount: 1 });

    const result = await tx((trx) =>
      store.upsertCorrection(trx, {
        userId: LEARNER,
        origin: { kind: "unclassed" },
        saidAt: new Date(),
        rule: "Mine",
        category: "style",
        profileId: null,
        existingRuleId: id,
      }),
    );

    expect(result).toEqual({ kind: "reinforced", id });
    const [after] = await db
      .select({ observationCount: steeringRules.observationCount })
      .from(steeringRules)
      .where(eq(steeringRules.id, id));
    expect(after?.observationCount).toBe(2);
    expect(await stateOf(id)).toBe("live");
  });

  it("upsertCorrection leaves a disabled operator rule disabled and reports stale", async () => {
    const id = await row({
      rule: "Off",
      source: "manual",
      status: "disabled",
      observationCount: 1,
    });

    const result = await tx((trx) =>
      store.upsertCorrection(trx, {
        userId: LEARNER,
        origin: { kind: "unclassed" },
        saidAt: new Date(),
        rule: "Off",
        category: "style",
        profileId: null,
        existingRuleId: id,
      }),
    );

    expect(result).toEqual({ kind: "stale" });
    expect(await stateOf(id)).toBe("disabled");
    const [after] = await db
      .select({ observationCount: steeringRules.observationCount })
      .from(steeringRules)
      .where(eq(steeringRules.id, id));
    expect(after?.observationCount).toBe(1);
  });

  it("upsertCorrection reports a promotion only when a learning rule goes live", async () => {
    // A merged rule is live from its insert, whatever count the merge summed.
    const id = await row({ rule: "Merged", source: "evolution", observationCount: 1 });

    const result = await tx((trx) =>
      store.upsertCorrection(trx, {
        userId: LEARNER,
        origin: { kind: "unclassed" },
        saidAt: new Date(),
        rule: "Merged",
        category: "style",
        profileId: null,
        existingRuleId: id,
      }),
    );

    expect(result).toEqual({ kind: "reinforced", id });
    expect(await stateOf(id)).toBe("live");
  });

  it("upsertCorrection promotes a learned rule at its second observation", async () => {
    const id = await row({
      rule: "Learning",
      source: "correction",
      status: "learning",
      observationCount: 1,
    });

    const result = await tx((trx) =>
      store.upsertCorrection(trx, {
        userId: LEARNER,
        origin: { kind: "unclassed" },
        saidAt: new Date(),
        rule: "Learning",
        category: "style",
        profileId: null,
        existingRuleId: id,
      }),
    );

    expect(result).toEqual({ kind: "promoted", id });
    expect(await stateOf(id)).toBe("live");
  });

  describe("contradictLearningRule", () => {
    async function conversation(): Promise<string> {
      const userId = await seedUser();
      const profileId = await seedProfile(`p-${Math.random()}`);
      return (
        await tx((trx) =>
          conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
        )
      ).id;
    }

    async function countOf(id: string): Promise<number> {
      const [state] = await db
        .select({ observationCount: steeringRules.observationCount })
        .from(steeringRules)
        .where(eq(steeringRules.id, id));
      return expectDefined(state, id).observationCount;
    }

    /** A turn's first message, in `conversationId` or a conversation of its own. */
    async function turn(inConversation?: string, saidAt = new Date()): Promise<string> {
      const conversationId = inConversation ?? (await conversation());
      const conv = await tx((trx) => conversationStore.getConversation(trx, conversationId));
      const [message] = await db
        .insert(messages)
        .values({
          conversationId,
          role: "user",
          content: "said",
          profileId: expectDefined(conv, "conversation").profileId,
          model: "m",
          lastInboundMessageId: randomUUID(),
          firstInboundMessageId: null,
          outputTokens: -1,
          createdAt: saidAt,
        })
        .returning({ id: messages.id });
      return expectDefined(message, "message").id;
    }

    const contradict = (id: string, firstMessageId: string, saidAt = new Date()) =>
      tx((trx) => store.contradictLearningRule(trx, { id, firstMessageId, saidAt }));

    it("retires it on a contradiction from another turn of the same conversation", async () => {
      const conv = await conversation();
      const [turnA, turnB] = [await turn(conv), await turn(conv)];
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });

      expect(await contradict(id, turnA)).toBe("reset");
      expect(await contradict(id, turnB)).toBe("retired");
      expect(await reasonOf(id)).toEqual({ retiredReason: "contradicted", contradictedIn: turnB });
    });

    it("resets a learning rule's count on a first contradiction, and keeps it learning", async () => {
      const turnA = await turn();
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });

      expect(await contradict(id, turnA)).toBe("reset");
      expect(await countOf(id)).toBe(0);
      expect(await stateOf(id)).toBe("learning");
    });

    it("leaves a rule reinforced since the turn alone, whatever order the turns are read in", async () => {
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      await tx((trx) =>
        store.upsertCorrection(trx, {
          userId: LEARNER,
          origin: { kind: "unclassed" },
          saidAt: new Date(Date.now() + 60_000),
          rule: "Learning",
          category: "style",
          profileId: null,
          existingRuleId: id,
        }),
      );

      expect(await contradict(id, await turn(), new Date())).toBe("unchanged");
      expect((await reasonOf(id)).contradictedIn).toBeNull();
    });

    it("isn't undone by an older turn's reinforcement read after it", async () => {
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      const contradictedAt = new Date(Date.now() + 60_000);
      await contradict(id, await turn(undefined, contradictedAt), contradictedAt);
      const reinforce = (saidAt: Date) =>
        tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt,
            rule: "Learning",
            category: "style",
            profileId: null,
            existingRuleId: id,
          }),
        );

      expect(await reinforce(new Date())).toEqual({ kind: "stale" });
      expect(await countOf(id)).toBe(0);
      // Two turns since the contradiction graduate it, the later one read first.
      expect((await reinforce(new Date(contradictedAt.getTime() + 2000))).kind).toBe("reinforced");
      expect((await reinforce(new Date(contradictedAt.getTime() + 1000))).kind).toBe("promoted");
    });

    it("is recorded when read after a later statement, against reinforcements older still", async () => {
      const [monday, tuesday, wednesday] = [3, 2, 1].map(
        (d) => new Date(Date.now() - d * 86_400_000),
      );
      const said = (saidAt: Date | undefined, existingRuleId?: string) =>
        tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: expectDefined(saidAt, "day"),
            rule: "Bullet points",
            category: "style",
            profileId: null,
            ...(existingRuleId !== undefined && { existingRuleId }),
          }),
        );
      const inserted = await said(wednesday);
      const id = inserted.kind === "inserted" ? inserted.id : "";

      expect(await contradict(id, await turn(undefined, tuesday), tuesday)).toBe("recorded");
      expect(await countOf(id)).toBe(1);
      expect(await said(monday, id)).toEqual({ kind: "stale" });
      expect(await stateOf(id)).toBe("learning");
      expect((await said(new Date(), id)).kind).toBe("promoted");
    });

    it("doesn't outdate a reinforcement later in the same millisecond", async () => {
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      const contradicting = await turn();
      await db.execute(sql`UPDATE ${messages} SET created_at = now() + interval '1 minute'`);
      await db.execute(
        sql`UPDATE ${messages} SET created_at = date_trunc('milliseconds', created_at) + interval '123 microseconds'`,
      );
      const [message] = await db.select({ createdAt: messages.createdAt }).from(messages);
      const saidAt = expectDefined(message, "message").createdAt;
      await contradict(id, contradicting, saidAt);

      const reinforced = await tx((trx) =>
        store.upsertCorrection(trx, {
          userId: LEARNER,
          origin: { kind: "unclassed" },
          saidAt,
          rule: "Learning",
          category: "style",
          profileId: null,
          existingRuleId: id,
        }),
      );
      expect(reinforced.kind).toBe("reinforced");
    });

    it("reports a retry from the recorded turn by what the row shows, writing nothing more", async () => {
      const turnA = await turn();
      const saidAt = new Date();
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      await contradict(id, turnA, new Date(saidAt.getTime() + 1000));
      expect(await contradict(id, turnA, new Date(saidAt.getTime() + 1000))).toBe("reset");
      await tx((trx) =>
        store.upsertCorrection(trx, {
          userId: LEARNER,
          origin: { kind: "unclassed" },
          saidAt: new Date(saidAt.getTime() + 2000),
          rule: "Learning",
          category: "style",
          profileId: null,
          existingRuleId: id,
        }),
      );

      expect(await contradict(id, turnA, new Date(saidAt.getTime() + 1000))).toBe("recorded");
      expect(await countOf(id)).toBe(1);
      expect(await stateOf(id)).toBe("learning");
    });

    it("reports the same retirement to a retry from the retiring turn", async () => {
      const [turnA, turnB] = [await turn(), await turn()];
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      await contradict(id, turnA);
      await contradict(id, turnB);

      expect(await contradict(id, turnB)).toBe("retired");
      expect(await contradict(id, turnA)).toBe("unchanged");
      expect(await stateOf(id)).toBe("retired");
    });

    it("reports nothing to the resetting turn once another path retired the rule", async () => {
      const userId = await seedUser();
      const viaSet = await row({ rule: "No emojis", source: "correction", status: "learning" });
      const viaRemove = await row({
        rule: "Short replies",
        source: "correction",
        status: "learning",
      });
      const turnA = await turn();
      await contradict(viaSet, turnA);
      await contradict(viaRemove, turnA);
      // An instruction with the same text supersedes one.
      await set({ rule: "No emojis", userId });
      // Two reinforcements promote the other, which `rule_remove` can then retire.
      for (let i = 0; i < 2; i++) {
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: new Date(),
            rule: "Short replies",
            category: "style",
            profileId: null,
            existingRuleId: viaRemove,
          }),
        );
      }
      const profileId = await seedProfile("remover");
      await tx((trx) =>
        store.retireRulesByText(trx, {
          text: "Short replies",
          scope: ruleScope(profileId, userId),
          restricted: false,
        }),
      );
      expect([await stateOf(viaSet), await stateOf(viaRemove)]).toEqual(["retired", "retired"]);

      expect(await contradict(viaSet, turnA)).toBe("unchanged");
      expect(await contradict(viaRemove, turnA)).toBe("unchanged");
    });

    it("retires it on a contradiction from another turn, reinforced meanwhile or not", async () => {
      const [turnA, turnB] = [await turn(), await turn()];
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      await contradict(id, turnA);
      await tx((trx) =>
        store.upsertCorrection(trx, {
          userId: LEARNER,
          origin: { kind: "unclassed" },
          saidAt: new Date(),
          rule: "Learning",
          category: "style",
          profileId: null,
          existingRuleId: id,
        }),
      );
      expect(await stateOf(id)).toBe("learning");

      expect(await contradict(id, turnB)).toBe("retired");
      expect(await stateOf(id)).toBe("retired");
      expect(await reasonOf(id)).toEqual({ retiredReason: "contradicted", contradictedIn: turnB });
    });

    it("graduation clears the turn of a reset, so a live rule carries no learning data", async () => {
      const turnA = await turn();
      const id = await row({ rule: "Learning", source: "correction", status: "learning" });
      await contradict(id, turnA);
      const reinforce = () =>
        tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: new Date(),
            rule: "Learning",
            category: "style",
            profileId: null,
            existingRuleId: id,
          }),
        );

      expect(await reinforce()).toEqual({ kind: "reinforced", id });
      expect(await reasonOf(id)).toEqual({ retiredReason: null, contradictedIn: turnA });
      expect(await reinforce()).toEqual({ kind: "promoted", id });
      expect(await stateOf(id)).toBe("live");
      expect(await reasonOf(id)).toEqual({ retiredReason: null, contradictedIn: null });
    });

    it("refuses a live rule that carries a contradiction record", async () => {
      const turnA = await turn();

      await expect(
        db.insert(steeringRules).values({
          rule: "Live, marked",
          category: "style",
          status: "live",
          source: "correction",
          priority: 100,
          observationCount: 2,
          contradictedInTurnId: turnA,
        }),
      ).rejects.toMatchObject({
        cause: { message: expect.stringMatching(/chk_steering_rules_lifecycle/) },
      });
    });

    it("leaves a live, retired or instruction rule alone", async () => {
      const userId = await seedUser();
      const turnA = await turn();
      const active = await row({ rule: "Active", source: "correction" });
      const retired = await row({ rule: "Retired", source: "correction", status: "retired" });
      const instruction = await row({ rule: "Mine", source: "instruction", userId });

      for (const id of [active, retired, instruction]) {
        expect(await contradict(id, turnA)).toBe("unchanged");
      }
      expect([await stateOf(active), await stateOf(retired), await stateOf(instruction)]).toEqual([
        "live",
        "retired",
        "live",
      ]);
    });
  });

  it("getMemoryRules lists the live memory rules the staging profiles see, of every source", async () => {
    const userId = await seedUser();
    const otherUserId = await seedUser();
    const profileId = await seedProfile();
    const otherProfileId = await seedProfile("other");
    const unseenProfileId = await seedProfile("unseen");
    const memory = { category: "memory" };
    await row({ ...memory, rule: "Operator", source: "manual", observationCount: 0 });
    await row({ ...memory, rule: "Mine", source: "instruction", userId });
    await row({ ...memory, rule: "Persona", source: "instruction", userId, profileId });
    await row({ ...memory, rule: "Learned", source: "correction" });
    await row({
      ...memory,
      rule: "Other persona",
      source: "correction",
      profileId: otherProfileId,
    });
    await row({ ...memory, rule: "Theirs", source: "instruction", userId: otherUserId });
    await row({ ...memory, rule: "Learning", source: "correction", status: "learning" });
    await row({ ...memory, rule: "Withdrawn", source: "instruction", userId, status: "retired" });
    await row({ ...memory, rule: "Unseen", source: "correction", profileId: unseenProfileId });
    await row({ rule: "Style", source: "instruction", userId });

    const both = await tx((trx) =>
      store.getMemoryRules(trx, { profileIds: [profileId, otherProfileId], userId }),
    );
    const none = await tx((trx) => store.getMemoryRules(trx, { profileIds: [], userId }));
    const texts = (rules: ReadonlyArray<MemoryRule>) => rules.map((r) => r.rule).sort();

    expect(texts(both)).toEqual(["Learned", "Mine", "Operator", "Other persona", "Persona"]);
    expect(texts(memoryRulesFor(both, profileId))).toEqual([
      "Learned",
      "Mine",
      "Operator",
      "Persona",
    ]);
    expect(texts(memoryRulesFor(both, null))).toEqual(["Learned", "Mine", "Operator"]);
    expect(texts(none)).toEqual(["Learned", "Mine", "Operator"]);
    expect(
      both
        .filter((r) => r.fromUser)
        .map((r) => r.rule)
        .sort(),
    ).toEqual(["Mine", "Persona"]);
  });
});

describe("DrizzleSteeringRuleStore", () => {
  describe("steering rules", () => {
    it("returns live rules for profile + global, safety first", async () => {
      const profileId = await seedProfile();
      const otherProfileId = (
        await tx((trx) =>
          profileStore
            .createProfile(trx, {
              userId: null,
              name: "other",
              basePrompt: "p",
              model: "m",
              toolSet: [],
            })
            .then(expectOk),
        )
      ).id;

      // Insert rules via raw db since store doesn't expose createRule
      const { steeringRules } = await import("./schema.js");
      await db.insert(steeringRules).values([
        {
          rule: "Be concise",
          category: "style",
          status: "live",
          source: "manual",
          priority: 2,
          observationCount: 0,
          profileId,
        },
        {
          rule: "Global safety rule",
          category: "safety",
          status: "live",
          source: "manual",
          priority: 1,
          observationCount: 0,
          profileId: null,
        },
        {
          rule: "Inactive rule",
          category: "style",
          status: "disabled",
          source: "manual",
          priority: 0,
          observationCount: 0,
          profileId,
        },
        {
          rule: "Other profile rule",
          category: "domain",
          status: "live",
          source: "manual",
          priority: 0,
          observationCount: 0,
          profileId: otherProfileId,
        },
      ]);

      const rules = await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, null)));
      expect(rules).toEqual([
        { rule: "Global safety rule", section: "always", channelType: null },
        { rule: "Be concise", section: "always", channelType: null },
      ]);
    });

    it("sections each rule by its source", async () => {
      const profileId = await seedProfile();
      const userId = await seedUser();
      const { steeringRules } = await import("./schema.js");
      const rule = (
        text: string,
        source: "manual" | "seed" | "instruction" | "correction" | "evolution",
        priority: number,
        channelType: string | null,
      ) => ({
        rule: text,
        category: "style",
        status: "live" as const,
        source,
        priority,
        observationCount: 2,
        profileId: null,
        channelType,
        ...(source === "instruction" && { userId, quote: text }),
      });
      await db
        .insert(steeringRules)
        .values([
          rule("Channel default", "seed", 50, "telegram"),
          rule("Learned", "correction", 100, null),
          rule("Merged", "evolution", 100, null),
          rule("Stated", "instruction", 100, null),
          rule("Operator", "manual", 200, null),
        ]);

      const rules = await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, userId)));
      expect(Object.fromEntries(rules.map((r) => [r.rule, r.section]))).toEqual({
        Operator: "always",
        Stated: "from_user",
        Learned: "learned",
        Merged: "learned",
        "Channel default": "channel_defaults",
      });
    });

    it("orders a section by profile scope, then channel scope, then priority", async () => {
      const profileId = await seedProfile();
      const { steeringRules } = await import("./schema.js");
      const rule = (
        text: string,
        scope: { profileId: string | null; channelType: string | null },
        priority: number,
      ) => ({
        rule: text,
        category: "style",
        status: "live" as const,
        source: "correction" as const,
        priority,
        observationCount: 2,
        ...scope,
      });
      const everywhere = { profileId: null, channelType: null };
      // Inserted widest first, so id order is the reverse of the expected one.
      await db
        .insert(steeringRules)
        .values([
          rule("Everywhere, priority 100", everywhere, 100),
          rule("Everywhere, priority 90", everywhere, 90),
          rule("All profiles, on telegram", { profileId: null, channelType: "telegram" }, 10),
          rule("This profile, all channels", { profileId, channelType: null }, 10),
          rule("This profile, on telegram", { profileId, channelType: "telegram" }, 100),
        ]);

      expect(
        (await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, null)))).map(
          (r) => r.rule,
        ),
      ).toEqual([
        "This profile, on telegram",
        "This profile, all channels",
        "All profiles, on telegram",
        "Everywhere, priority 90",
        "Everywhere, priority 100",
      ]);
    });

    it("lists safety rules first in Always, whatever their scope and priority", async () => {
      const profileId = await seedProfile();
      const { steeringRules } = await import("./schema.js");
      await db.insert(steeringRules).values([
        {
          rule: "Profile style rule",
          category: "style",
          status: "live",
          source: "manual",
          priority: 1,
          observationCount: 0,
          profileId,
        },
        {
          rule: "Global safety rule",
          category: "safety",
          status: "live",
          source: "manual",
          priority: 500,
          observationCount: 0,
          profileId: null,
        },
      ]);

      expect(await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, null)))).toEqual([
        { rule: "Global safety rule", section: "always", channelType: null },
        { rule: "Profile style rule", section: "always", channelType: null },
      ]);
    });

    it("insertSeedRule writes a live, global channel default", async () => {
      const { id } = await tx((trx) =>
        store.insertSeedRule(trx, {
          rule: "Avoid tables",
          category: "style",
          channelType: "telegram",
          priority: 50,
        }),
      );

      const { steeringRules } = await import("./schema.js");
      const rows = await db
        .select({
          source: steeringRules.source,
          status: steeringRules.status,
          profileId: steeringRules.profileId,
          channelType: steeringRules.channelType,
          priority: steeringRules.priority,
          observationCount: steeringRules.observationCount,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, id));
      expect(rows).toEqual([
        {
          source: "seed",
          status: "live",
          profileId: null,
          channelType: "telegram",
          priority: 50,
          observationCount: 0,
        },
      ]);
    });

    it("hasChannelDefaults counts only the channel's seed rules", async () => {
      const { steeringRules } = await import("./schema.js");
      const has = () => tx((trx) => store.hasChannelDefaults(trx, "telegram"));
      const insert = (source: "manual" | "seed" | "correction", channelType: string) =>
        db.insert(steeringRules).values({
          rule: `${source} on ${channelType}`,
          category: "style",
          status: "live",
          source,
          priority: 100,
          observationCount: 2,
          profileId: null,
          channelType,
        });

      await insert("correction", "telegram");
      await insert("manual", "telegram");
      await insert("seed", "slack");
      expect(await has()).toBe(false);

      await insert("seed", "telegram");
      expect(await has()).toBe(true);
    });

    it("lists tied priorities the last stated first, in whatever order their turns were read", async () => {
      const profileId = await seedProfile();
      // Created and graduated the way the Observer does it: each correction is
      // inserted at the same priority, then promoted by an in-place update that
      // moves its row in the heap. The first graduates last, from an older turn.
      const observe = async (rule: string, saidOn: string, existingRuleId?: string) =>
        applied(
          await tx((trx) =>
            store.upsertCorrection(trx, {
              userId: LEARNER,
              origin: { kind: "unclassed" },
              saidAt: new Date(saidOn),
              rule,
              category: "style",
              profileId: null,
              ...(existingRuleId !== undefined && { existingRuleId }),
            }),
          ),
        );
      const first = await observe("First rule", "2026-05-01");
      const second = await observe("Second rule", "2026-05-02");
      await observe("Second rule", "2026-05-04", second.id);
      await observe("First rule", "2026-05-03", first.id);

      expect(await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, LEARNER)))).toEqual([
        { rule: "Second rule", section: "learned", channelType: null },
        { rule: "First rule", section: "learned", channelType: null },
      ]);
      expect(
        (await tx((trx) => store.getCorrections(trx, ruleScope(profileId, LEARNER)))).map(
          (c) => c.rule,
        ),
      ).toEqual(["First rule", "Second rule"]);
    });

    it("returns empty array when no live rules", async () => {
      const profileId = await seedProfile();
      expect(await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, null)))).toEqual([]);
    });

    it("returns every channel's rules with their channel, the narrower scope first", async () => {
      const profileId = await seedProfile();
      const { steeringRules: sr } = await import("./schema.js");
      await db.insert(sr).values([
        {
          rule: "Global rule",
          category: "style",
          status: "live",
          source: "manual",
          priority: 1,
          observationCount: 0,
          profileId: null,
          channelType: null,
        },
        {
          rule: "Telegram rule",
          category: "style",
          status: "live",
          source: "manual",
          priority: 2,
          observationCount: 0,
          profileId: null,
          channelType: "telegram",
        },
        {
          rule: "Slack rule",
          category: "style",
          status: "live",
          source: "manual",
          priority: 3,
          observationCount: 0,
          profileId: null,
          channelType: "slack",
        },
      ]);

      expect(await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, null)))).toEqual([
        { rule: "Telegram rule", section: "always", channelType: "telegram" },
        { rule: "Slack rule", section: "always", channelType: "slack" },
        { rule: "Global rule", section: "always", channelType: null },
      ]);
    });
  });

  describe("evolution: corrections", () => {
    it("getCorrections returns correction-sourced rules with channelType for profile + global", async () => {
      const profileId = await seedProfile();

      const { steeringRules } = await import("./schema.js");
      await db.insert(steeringRules).values([
        {
          rule: "Be concise",
          category: "style",
          status: "learning",
          source: "correction",
          priority: 100,
          observationCount: 1,
          profileId: null,
        },
        {
          rule: "No long voice notes",
          category: "style",
          status: "live",
          source: "correction",
          priority: 100,
          observationCount: 2,
          profileId: null,
          channelType: "telegram",
        },
        {
          rule: "Manual rule",
          category: "safety",
          status: "live",
          source: "manual",
          priority: 1,
          observationCount: 0,
          profileId: null,
        },
      ]);

      const corrections = await tx((trx) => store.getCorrections(trx, ruleScope(profileId, null)));
      expect(corrections).toHaveLength(2);
      expect(
        corrections.map((c) => ({
          rule: c.rule,
          channelType: c.channelType,
          priority: c.priority,
        })),
      ).toEqual([
        { rule: "Be concise", channelType: null, priority: 100 },
        { rule: "No long voice notes", channelType: "telegram", priority: 100 },
      ]);
    });

    it("upsertCorrection inserts new rule as learning with observationCount 1", async () => {
      const result = applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: new Date(),
            rule: "Prefer bullet points",
            category: "style",
            profileId: null,
          }),
        ),
      );

      expect(result.kind).toBe("inserted");

      const { steeringRules } = await import("./schema.js");
      const rows = await db
        .select({
          rule: steeringRules.rule,
          status: steeringRules.status,
          source: steeringRules.source,
          observationCount: steeringRules.observationCount,
          priority: steeringRules.priority,
          channelType: steeringRules.channelType,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, result.id));

      expect(rows[0]).toEqual({
        rule: "Prefer bullet points",
        status: "learning",
        source: "correction",
        observationCount: 1,
        priority: 100,
        channelType: null,
      });
    });

    it("upsertCorrection persists channelType on a new rule when supplied", async () => {
      const result = applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: new Date(),
            rule: "Skip markdown headings here",
            category: "style",
            profileId: null,
            channelType: "telegram",
          }),
        ),
      );

      const { steeringRules } = await import("./schema.js");
      const rows = await db
        .select({ channelType: steeringRules.channelType })
        .from(steeringRules)
        .where(eq(steeringRules.id, result.id));

      expect(rows[0]?.channelType).toBe("telegram");
    });

    it("upsertCorrection increments existing rule without promotion when count < 2", async () => {
      // Insert a rule that's already been seen once but needs special handling
      // (observationCount will go to 2 on increment, which triggers promotion)
      // So for this test, we need a rule with observationCount = 0 (edge case)
      const { steeringRules } = await import("./schema.js");
      const [inserted] = await db
        .insert(steeringRules)
        .values({
          rule: "Test rule",
          category: "style",
          status: "learning",
          source: "correction",
          priority: 100,
          observationCount: 0,
        })
        .returning({ id: steeringRules.id });

      const result = applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: new Date(),
            rule: "Test rule",
            category: "style",
            profileId: null,
            existingRuleId: inserted!.id,
          }),
        ),
      );

      expect(result.kind).toBe("reinforced");

      const rows = await db
        .select({
          observationCount: steeringRules.observationCount,
          status: steeringRules.status,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, inserted!.id));

      expect(rows[0]).toEqual({ observationCount: 1, status: "learning" });
    });

    it("upsertCorrection graduates rule to live when observationCount reaches 2", async () => {
      // Insert with observationCount = 1 — next increment crosses the threshold
      const { steeringRules } = await import("./schema.js");
      const [inserted] = await db
        .insert(steeringRules)
        .values({
          rule: "Be concise",
          category: "style",
          status: "learning",
          source: "correction",
          priority: 100,
          observationCount: 1,
        })
        .returning({ id: steeringRules.id });

      const result = applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt: new Date(),
            rule: "Be concise",
            category: "style",
            profileId: null,
            existingRuleId: inserted!.id,
          }),
        ),
      );

      expect(result.kind).toBe("promoted");

      const rows = await db
        .select({
          observationCount: steeringRules.observationCount,
          status: steeringRules.status,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, inserted!.id));

      expect(rows[0]).toEqual({ observationCount: 2, status: "live" });
    });

    it("upsertCorrection does not re-promote an already live rule, and dates it by the turn", async () => {
      const saidAt = new Date(Date.now() + 60_000);
      const { steeringRules } = await import("./schema.js");
      const [inserted] = await db
        .insert(steeringRules)
        .values({
          rule: "Already active",
          category: "domain",
          status: "live",
          source: "correction",
          priority: 100,
          observationCount: 5,
        })
        .returning({ id: steeringRules.id });

      const result = applied(
        await tx((trx) =>
          store.upsertCorrection(trx, {
            userId: LEARNER,
            origin: { kind: "unclassed" },
            saidAt,
            rule: "Already active",
            category: "domain",
            profileId: null,
            existingRuleId: inserted!.id,
          }),
        ),
      );

      expect(result.kind).toBe("reinforced");

      const rows = await db
        .select({
          observationCount: steeringRules.observationCount,
          statedAt: steeringRules.statedAt,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, inserted!.id));

      expect(rows).toEqual([{ observationCount: 6, statedAt: saidAt }]);
    });

    it("countLiveLearnedRules counts global + profile-specific", async () => {
      const profileId = await seedProfile();

      const { steeringRules } = await import("./schema.js");
      await db.insert(steeringRules).values([
        {
          rule: "Global rule",
          category: "style",
          status: "live",
          source: "correction",
          priority: 100,
          observationCount: 2,
          profileId: null,
        },
        {
          rule: "Profile rule",
          category: "domain",
          status: "live",
          source: "correction",
          priority: 100,
          observationCount: 2,
          profileId,
        },
        {
          rule: "Inactive rule",
          category: "style",
          status: "learning",
          source: "correction",
          priority: 100,
          observationCount: 1,
          profileId: null,
        },
      ]);

      expect(await tx((trx) => store.countLiveLearnedRules(trx, ruleScope(profileId, null)))).toBe(
        2,
      );
    });

    it("replaceRules deletes old and inserts new atomically", async () => {
      const { steeringRules } = await import("./schema.js");
      const inserted = await db
        .insert(steeringRules)
        .values([
          {
            rule: "Rule A",
            category: "style",
            status: "live",
            source: "correction",
            priority: 100,
            observationCount: 3,
          },
          {
            rule: "Rule B",
            category: "style",
            status: "live",
            source: "correction",
            priority: 100,
            observationCount: 2,
          },
        ])
        .returning({ id: steeringRules.id });

      const oldIds = inserted.map((r) => r.id);

      const result = await tx((trx) =>
        store
          .replaceRules(trx, {
            oldIds,
            newRule: {
              rule: "Combined rule A+B",
              category: "style",
              profileId: null,
              channelType: null,
              priority: 100,
              observationCount: 5,
              userId: null,
              origin: null,
            },
          })
          .then(expectOk),
      );

      // Old rules deleted
      const remaining = await db.select({ id: steeringRules.id }).from(steeringRules);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.id).toBe(result.id);

      // New rule has correct values, channelType persists as null
      const rows = await db
        .select({
          rule: steeringRules.rule,
          source: steeringRules.source,
          status: steeringRules.status,
          observationCount: steeringRules.observationCount,
          channelType: steeringRules.channelType,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, result.id));

      expect(rows[0]).toEqual({
        rule: "Combined rule A+B",
        source: "evolution",
        status: "live",
        observationCount: 5,
        channelType: null,
      });
    });

    it("replaceRules persists channelType when supplied", async () => {
      const { steeringRules } = await import("./schema.js");
      const inserted = await db
        .insert(steeringRules)
        .values([
          {
            rule: "Avoid markdown headings on Telegram",
            category: "style",
            status: "live",
            source: "correction",
            priority: 100,
            observationCount: 3,
            channelType: "telegram",
          },
          {
            rule: "Skip headings in Telegram replies",
            category: "style",
            status: "live",
            source: "correction",
            priority: 100,
            observationCount: 2,
            channelType: "telegram",
          },
        ])
        .returning({ id: steeringRules.id });

      const oldIds = inserted.map((r) => r.id);

      const result = await tx((trx) =>
        store
          .replaceRules(trx, {
            oldIds,
            newRule: {
              rule: "Avoid markdown headings in Telegram replies",
              category: "style",
              profileId: null,
              channelType: "telegram",
              priority: 100,
              observationCount: 5,
              userId: null,
              origin: null,
            },
          })
          .then(expectOk),
      );

      const rows = await db
        .select({
          rule: steeringRules.rule,
          channelType: steeringRules.channelType,
          source: steeringRules.source,
        })
        .from(steeringRules)
        .where(eq(steeringRules.id, result.id));

      expect(rows[0]).toEqual({
        rule: "Avoid markdown headings in Telegram replies",
        channelType: "telegram",
        source: "evolution",
      });
    });

    it("replaceRules result visible in getActiveRules", async () => {
      const profileId = await seedProfile();

      const { steeringRules } = await import("./schema.js");
      const inserted = await db
        .insert(steeringRules)
        .values([
          {
            rule: "Old rule",
            category: "style",
            status: "live",
            source: "correction",
            priority: 100,
            observationCount: 2,
            profileId: null,
          },
        ])
        .returning({ id: steeringRules.id });

      await tx((trx) =>
        store
          .replaceRules(trx, {
            oldIds: [inserted[0]!.id],
            newRule: {
              rule: "New consolidated rule",
              category: "style",
              profileId: null,
              channelType: null,
              priority: 100,
              observationCount: 2,
              userId: null,
              origin: null,
            },
          })
          .then(expectOk),
      );

      const rules = await tx((trx) => store.getActiveRules(trx, ruleScope(profileId, null)));
      expect(rules).toEqual([
        { rule: "New consolidated rule", section: "learned", channelType: null },
      ]);
    });
  });
});
