import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type MemoryOrigin, originFrom, recordedOrigin } from "../memory-tags.js";
import {
  RULE_SECTIONS,
  type RuleSection,
  ruleSection,
  type SectionedRule,
} from "../rule-sections.js";
import { inSavepoint, type RuleGroupChanged } from "./errors.js";
import {
  INSTRUCTION_RULE_KEY,
  LIVE_INSTRUCTION_RULE,
  messages,
  normalizedRuleText,
  type SteeringRuleRetireReason,
  type SteeringRuleSourceValue,
  type SteeringRuleStatusValue,
  steeringRules,
} from "./schema.js";

/**
 * The most live instruction rules a user holds, which keeps `# Rules` near 45
 * rules (design/evolution.md → Explicit Instructions → Tools). Two concurrent
 * sets can pass it by one: snapshot isolation doesn't predicate-lock, and the
 * residual is benign at single-user scale.
 */
export const INSTRUCTION_RULE_LIMIT = 20;

/** The retired rules `listRules` returns, most recently retired first. */
const RETIRED_RULES_LISTED = 20;

/**
 * The rules one reader sees: global and `profileId`'s own, no other user's, the
 * user's instructions if `seesUserRules`, and the learned ones whose words it
 * may be shown.
 */
export interface RuleScope {
  profileId: string;
  userId: string;
  /** False for a third-party or unloadable profile, from which the user's instructions are withheld. */
  seesUserRules: boolean;
  /** Whether the reader may be shown words of an origin (`loadReaders`). */
  mayBeShown: (origin: MemoryOrigin) => boolean;
}

/** A standing instruction the user stated; see `setInstructionRule`. */
export interface InstructionRuleParams {
  rule: string;
  category: "style" | "domain" | "memory";
  userId: string;
  /** Null for every profile; a restricted-class profile's own id otherwise. */
  profileId: string | null;
  /** Null for every channel. */
  channelType: string | null;
  /** The user's words that state it. */
  quote: string;
}

/**
 * The live instruction rule a set wrote (`new`) or found (`existing`), whether
 * an earlier call or a retry of this one wrote it; `createdAt` tells them apart.
 */
export interface InstructionRuleRow {
  kind: "new" | "existing";
  id: string;
  createdAt: Date;
}

/**
 * `at_limit`: the user holds `INSTRUCTION_RULE_LIMIT` live rules and nothing
 * was written. A value, not a throw: `rule_set` turns it into a tool error,
 * throwing it only to roll back its `replaces` retirements.
 */
export type SetInstructionRuleResult = InstructionRuleRow | { kind: "at_limit"; live: number };

/** A rule whose text matched, as `retireRulesByText` returns it. */
export interface RuleMatch {
  id: string;
  rule: string;
  source: SteeringRuleSourceValue;
  status: SteeringRuleStatusValue;
  profileId: string | null;
  channelType: string | null;
  /** When a retired rule was retired; null in every other status. */
  retractedAt: Date | null;
}

/** The rules visible to a scope whose text matched, by what retiring did to them. */
export interface RetireRulesResult {
  /** Retired by this call. */
  retired: ReadonlyArray<RuleMatch>;
  /** Retired before it, so a repeat finds what the first call retired. */
  alreadyRetired: ReadonlyArray<RuleMatch>;
  /** Live, and not the scope's to retire: an operator rule, a channel default, or a wider rule in a restricted class. */
  notRemovable: ReadonlyArray<RuleMatch>;
}

/** A steering rule with what review shows of it. */
export interface ReviewedRule {
  id: string;
  rule: string;
  category: string;
  source: SteeringRuleSourceValue;
  status: SteeringRuleStatusValue;
  section: RuleSection;
  profileId: string | null;
  channelType: string | null;
  observationCount: number;
  quote: string | null;
  createdAt: Date;
  retractedAt: Date | null;
}

/** The rules a scope sees: live in `# Rules` order, then learning, then the latest retired. */
export interface RuleReview {
  live: ReadonlyArray<ReviewedRule>;
  learning: ReadonlyArray<ReviewedRule>;
  retired: ReadonlyArray<ReviewedRule>;
}

/** What `contradictLearningRule` did. */
export type ContradictionOutcome = "recorded" | "reset" | "retired" | "unchanged";

/**
 * What `upsertCorrection` did: wrote a learning row, counted a reinforcement,
 * promoted a learning rule to live, or, with no live or learning row to
 * reinforce or one contradicted after the turn, wrote nothing.
 */
export type UpsertCorrectionResult =
  | { kind: "inserted"; id: string }
  | { kind: "reinforced"; id: string }
  | { kind: "promoted"; id: string }
  | { kind: "stale" };

/** The sources a user may retire: their instructions and what was learned from them. */
const REMOVABLE_RULE_SOURCES: ReadonlyArray<SteeringRuleSourceValue> = [
  "instruction",
  "correction",
  "evolution",
];

/** The sources consolidation merges. */
const LEARNED_RULE_SOURCES: ReadonlyArray<SteeringRuleSourceValue> = ["correction", "evolution"];

/**
 * The statuses the Observer reads, reinforces and consolidates: live or
 * learning. A disabled rule is the operator's, a retired one the record.
 */
const OBSERVER_STATUSES: ReadonlyArray<ObserverStatus> = ["live", "learning"];
type ObserverStatus = Extract<SteeringRuleStatusValue, "live" | "learning">;

/**
 * `# Rules` order within a section: `safety` first (only operators write it),
 * then the narrower scope, so it is listed before a wider rule it conflicts
 * with, then priority, then the one stated last, which supersedes an older
 * rule on equal scope and priority. The `id` also keeps the order fixed across
 * an in-place update, which moves a row in the heap.
 */
const RULE_ORDER = [
  desc(eq(steeringRules.category, "safety")),
  asc(isNull(steeringRules.profileId)),
  asc(isNull(steeringRules.channelType)),
  asc(steeringRules.priority),
  desc(steeringRules.statedAt),
  desc(steeringRules.id),
];

/** The rows `scope` sees but for the learned rules' origins, which `isShown` decides. */
function visibleTo(scope: Omit<RuleScope, "mayBeShown">): SQL | undefined {
  return and(
    or(isNull(steeringRules.profileId), eq(steeringRules.profileId, scope.profileId)),
    ofUser(scope.userId),
    scope.seesUserRules ? undefined : ne(steeringRules.source, "instruction"),
  );
}

/** The user's rules, and those of no one user. */
function ofUser(userId: string): SQL | undefined {
  return or(isNull(steeringRules.userId), eq(steeringRules.userId, userId));
}

/** Whether the scope may be shown a row: a learned rule by its words' origin, any other always. */
function isShown(scope: Pick<RuleScope, "mayBeShown">) {
  return (row: { source: SteeringRuleSourceValue; origin: string | null }): boolean =>
    !LEARNED_RULE_SOURCES.includes(row.source) || scope.mayBeShown(originFrom(row.origin));
}

/** The user's live instruction rules. */
function liveInstructionRulesOf(userId: string): SQL | undefined {
  return and(
    eq(steeringRules.source, "instruction"),
    eq(steeringRules.status, "live"),
    eq(steeringRules.userId, userId),
  );
}

/** What correction extraction reads of a rule. */
const EXTRACTION_RULE_COLUMNS = {
  id: steeringRules.id,
  rule: steeringRules.rule,
  category: steeringRules.category,
  status: steeringRules.status,
  observationCount: steeringRules.observationCount,
  priority: steeringRules.priority,
  channelType: steeringRules.channelType,
  source: steeringRules.source,
  userId: steeringRules.userId,
  origin: steeringRules.origin,
};

type ExtractionRuleRow = Pick<
  typeof steeringRules.$inferSelect,
  keyof typeof EXTRACTION_RULE_COLUMNS
>;

/** A steering rule as correction extraction reads it: live or learning. */
export interface ExtractionRule extends Omit<ExtractionRuleRow, "status" | "source"> {
  status: ObserverStatus;
}

/** A row an extraction read selected, its status narrowed to the ones its WHERE admits. */
function toExtractionRule({ source: _, ...row }: ExtractionRuleRow): ExtractionRule {
  return match(row.status)
    .with("live", "learning", (status) => ({ ...row, status }))
    .with("disabled", "retired", (status) => {
      throw new Error(`steering rule ${row.id} read for extraction as ${status}`);
    })
    .exhaustive();
}

/** A live `memory`-category rule, as `getMemoryRules` returns it. */
export interface MemoryRule {
  rule: string;
  /** Null for every profile. */
  profileId: string | null;
  /** An instruction rule the user set, which a third-party profile doesn't see. */
  fromUser: boolean;
  /** Whose words a learned rule came from; null for any other rule, which carries no label. */
  origin: MemoryOrigin | null;
}

/** The rules of `rules` that a staging profile sees; a null profile sees the global ones. */
export function memoryRulesFor(
  rules: ReadonlyArray<MemoryRule>,
  profileId: string | null,
): ReadonlyArray<MemoryRule> {
  return rules.filter((r) => r.profileId === null || r.profileId === profileId);
}

/**
 * Whether `rules` hold one of the user's own rules that a profile not seeing
 * the user's instruction rules (`seesUserRules` false) would be bound by
 * without being shown it.
 */
export function bindsUnseenUserRule(
  rules: ReadonlyArray<MemoryRule>,
  seesUserRules: boolean,
): boolean {
  return !seesUserRules && rules.some((r) => r.fromUser);
}

function textMatches(text: string): SQL {
  return eq(normalizedRuleText(steeringRules.rule), normalizedRuleText(sql`${text}`));
}

/**
 * `''` shares `uq_steering_rules_instruction`'s key with NULL (every channel)
 * but matches only itself in `inScope`, so a set would answer `existing` for
 * another scope's rule.
 */
function assertChannelType(channelType: string | null): void {
  if (channelType === "") {
    throw new Error("empty channel type: pass null for every channel");
  }
}

/** Exactly this profile and channel scope, NULL matching NULL. */
function inScope(profileId: string | null, channelType: string | null): SQL | undefined {
  return and(
    profileId === null ? isNull(steeringRules.profileId) : eq(steeringRules.profileId, profileId),
    channelType === null
      ? isNull(steeringRules.channelType)
      : eq(steeringRules.channelType, channelType),
  );
}

/**
 * Keyed insert on `uq_steering_rules_instruction`: see
 * `.agents/rules/store-pattern.md` → Keyed inserts. Raw SQL because
 * `onConflictDoUpdate` takes column targets only, and the index's key is
 * expressions.
 */
async function upsertInstructionRule(
  tx: Transaction,
  params: InstructionRuleParams,
): Promise<InstructionRuleRow> {
  const upserted = tx
    .$with("upserted", {
      id: sql<string>`id`.as("id"),
      createdAt: sql<Date>`created_at`.mapWith(steeringRules.createdAt).as("created_at"),
      inserted: sql<boolean>`inserted`.as("inserted"),
    })
    .as(sql`
      INSERT INTO ${steeringRules}
        (rule, category, status, source, priority, observation_count, user_id, profile_id,
          channel_type, quote)
      VALUES (${params.rule}, ${params.category}, 'live', 'instruction', 100, 1, ${params.userId},
        ${params.profileId}, ${params.channelType}, ${params.quote})
      ON CONFLICT (${sql.join([...INSTRUCTION_RULE_KEY], sql`, `)}) WHERE ${LIVE_INSTRUCTION_RULE}
      DO UPDATE SET user_id = excluded.user_id
      RETURNING id, created_at, (xmax = 0) AS inserted
    `);
  const { inserted, ...row } = single(await tx.with(upserted).select().from(upserted));
  return { kind: inserted ? "new" : "existing", ...row };
}

/** The columns a retirement writes; a contradiction's also records its turn. */
function retirement(reason: SteeringRuleRetireReason) {
  return {
    status: "retired" as const,
    retractedAt: sql`now()`,
    retiredReason: reason,
    statedAt: sql`now()`,
  };
}

/** `stated_at` moved to `saidAt`, or kept when the row already rests on something later. */
function restatedAt(saidAt: Date): SQL {
  return sql`GREATEST(${steeringRules.statedAt}, ${saidAt.toISOString()}::timestamptz)`;
}

/**
 * Whether the turn that contradicted the rule had begun by `at`: when its first
 * message was sent. `stated_at` can't tell: a reinforcement read since may have
 * moved it on.
 */
function contradictedBy(tx: Transaction, at: Date): SQL {
  return exists(
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, steeringRules.contradictedInTurnId),
          // `at` is the column's microseconds cut to milliseconds.
          lt(messages.createdAt, new Date(at.getTime() + 1)),
        ),
      ),
  );
}

/** No contradiction record, for a retirement that isn't one. */
const NO_CONTRADICTION_MARKER = { contradictedInTurnId: null } as const;

const RULE_MATCH_COLUMNS = {
  id: steeringRules.id,
  rule: steeringRules.rule,
  source: steeringRules.source,
  status: steeringRules.status,
  profileId: steeringRules.profileId,
  channelType: steeringRules.channelType,
  retractedAt: steeringRules.retractedAt,
};

const REVIEWED_RULE_COLUMNS = {
  ...RULE_MATCH_COLUMNS,
  category: steeringRules.category,
  observationCount: steeringRules.observationCount,
  quote: steeringRules.quote,
  createdAt: steeringRules.createdAt,
  origin: steeringRules.origin,
};

/**
 * The `steering_rules` rows through their lifecycle (design/evolution.md →
 * Explicit Instructions → Lifecycle): operator and channel defaults, the
 * user's standing instructions, and the corrections the Observer learns,
 * promotes, consolidates and retires.
 */
export interface SteeringRuleStore {
  /**
   * The live steering rules `scope` sees, every channel's included, each with
   * its `# Rules` section and channel, in the order `# Rules` lists them
   * within a section.
   */
  getActiveRules(tx: Transaction, scope: RuleScope): Promise<ReadonlyArray<SectionedRule>>;

  // --- Evolution: correction extraction ---

  /** Whether a channel's defaults have been seeded. */
  hasChannelDefaults(tx: Transaction, channelType: string): Promise<boolean>;

  /** Insert a live channel default (`source = 'seed'`) for every profile. */
  insertSeedRule(
    tx: Transaction,
    params: {
      rule: string;
      category: string;
      channelType: string;
      priority: number;
    },
  ): Promise<{ id: string }>;

  /** The live and learning learned rules the scope sees, for extraction and consolidation. */
  getCorrections(tx: Transaction, scope: RuleScope): Promise<ReadonlyArray<ExtractionRule>>;

  /**
   * The user's live instruction rules the profile sees, for extraction:
   * listed apart from `getCorrections` so consolidation never loads them.
   */
  getInstructionRules(
    tx: Transaction,
    scope: Pick<RuleScope, "profileId" | "userId">,
  ): Promise<ReadonlyArray<ExtractionRule>>;

  /**
   * Whether a live instruction rule of the user's with this text (normalized)
   * covers a rule in `channelType` (null for every channel), seen from
   * `profileId`'s conversation: the instruction is global or that profile's,
   * and on every channel or that one. A channel rule doesn't cover another
   * channel or every channel.
   */
  hasInstructionRule(
    tx: Transaction,
    params: { userId: string; text: string; profileId: string; channelType: string | null },
  ): Promise<boolean>;

  /**
   * Whether a rule with this text (normalized), in exactly this channel scope
   * and visible to the scope, was retired by something said after
   * `since`: a correction older than the withdrawal neither brings it back nor
   * counts toward a rule learned again since.
   */
  wasRuleRetiredSince(
    tx: Transaction,
    params: {
      text: string;
      channelType: string | null;
      since: Date;
      scope: RuleScope;
    },
  ): Promise<boolean>;

  /**
   * Insert a new correction of `userId` and `origin`, learning (`inserted`), or
   * reinforce an existing rule (`reinforced`), which promotes a learning rule to
   * live when its observation count reaches 2 and clears its contradiction
   * record (`promoted`). Either way the rule counts as stated at `saidAt`, when the
   * turn took place, unless it was stated later. `stale` when
   * `existingRuleId` names no live or learning rule (it was retired or merged
   * since the caller read it) or one contradicted by a turn later than
   * `saidAt`, and nothing is written.
   */
  upsertCorrection(
    tx: Transaction,
    params: {
      rule: string;
      category: string;
      profileId: string | null;
      userId: string;
      /** Whose words a new rule holds; an existing one keeps its own. */
      origin: MemoryOrigin;
      channelType?: string | null;
      saidAt: Date;
      existingRuleId?: string;
    },
  ): Promise<UpsertCorrectionResult>;

  /**
   * Apply a contradiction from the turn whose first message is
   * `firstMessageId`, which took place at `saidAt`, to a learned rule
   * still learning. Its recorded contradiction is never newer than its last
   * statement, so the turn falls in one of three places, whatever order turns
   * are read in:
   *
   * | The turn is | Outcome |
   * |-|-|
   * | older than the recorded contradiction | `unchanged` |
   * | older than the last statement only | `recorded`: replaces the recorded turn, and the statement keeps its count |
   * | newer than both | `reset` to a count of 0 and recorded; `retired` when another turn was recorded before |
   *
   * One from the recorded turn writes nothing and reports what the row shows
   * that turn did. One against a rule that is live, retired otherwise or not
   * learned is `unchanged`.
   */
  contradictLearningRule(
    tx: Transaction,
    params: { id: string; firstMessageId: string; saidAt: Date },
  ): Promise<ContradictionOutcome>;

  /**
   * The live `memory`-category rules, of every source, that any of
   * `profileIds` sees: global ones and each profile's own, among instruction
   * rules only `userId`'s. Learned ones come with their origin, unchecked:
   * `loadMemoryRuleBindings` picks the rules that bind one profile.
   */
  getMemoryRules(
    tx: Transaction,
    scope: { profileIds: ReadonlyArray<string>; userId: string },
  ): Promise<ReadonlyArray<MemoryRule>>;

  /** Count the live learned rules (`correction`, `evolution`) the scope sees: what consolidation merges. */
  countLiveLearnedRules(tx: Transaction, scope: RuleScope): Promise<number>;

  /**
   * Replace a group of learned rules with one consolidated rule, or, when a
   * rule in the group is retired, gone, not learned, or not of the new rule's
   * user and origin, change nothing and return `rule_group_changed`.
   */
  replaceRules(
    tx: Transaction,
    params: {
      oldIds: string[];
      newRule: {
        rule: string;
        category: string;
        profileId: string | null;
        userId: string | null;
        /** The recorded origin every rule of the group has (`recordedOrigin`). */
        origin: string | null;
        channelType: string | null;
        priority: number;
        observationCount: number;
      };
    },
  ): Promise<Result<{ id: string }, RuleGroupChanged>>;

  // --- Explicit instructions ---

  /**
   * Set a standing instruction as a live rule, unless a live instruction rule
   * with the same text (normalized) and scope is already there, or the user
   * holds `INSTRUCTION_RULE_LIMIT`. Throws on an empty `channelType`. A set or an existing rule retires the
   * live and learning learned rules with the same text and scope: the
   * instruction supersedes them. Keyed on `uq_steering_rules_instruction`: a
   * concurrent identical set fails with 40001, and the transactor's retry
   * returns the winner's row as `existing`.
   */
  setInstructionRule(
    tx: Transaction,
    params: InstructionRuleParams,
  ): Promise<SetInstructionRuleResult>;

  /**
   * Retire the live `instruction`, `correction` and `evolution` rules visible
   * to the scope whose text matches `text` (normalized); `restricted` limits
   * that to the rules scoped to its profile. Returns every live or retired
   * visible match. Fits `rule_remove`; `replaces` needs its own shape
   * (design/evolution.md → Implementation Outline, step 3).
   */
  retireRulesByText(
    tx: Transaction,
    params: { text: string; scope: RuleScope; restricted: boolean },
  ): Promise<RetireRulesResult>;

  /**
   * The rules a profile shows its user, for review: every live rule it sees,
   * the user's instruction rules included, the learning ones and the most
   * recently retired. A disabled rule is the operator's and is left out.
   */
  listRules(tx: Transaction, scope: RuleScope): Promise<RuleReview>;
}

export class DrizzleSteeringRuleStore implements SteeringRuleStore {
  async getActiveRules(tx: Transaction, scope: RuleScope): Promise<ReadonlyArray<SectionedRule>> {
    const rows = await tx
      .select({
        rule: steeringRules.rule,
        source: steeringRules.source,
        channelType: steeringRules.channelType,
        origin: steeringRules.origin,
      })
      .from(steeringRules)
      .where(and(eq(steeringRules.status, "live"), visibleTo(scope)))
      .orderBy(...RULE_ORDER);
    return rows.filter(isShown(scope)).map((r) => ({
      rule: r.rule,
      section: ruleSection(r.source),
      channelType: r.channelType,
    }));
  }

  async hasChannelDefaults(tx: Transaction, channelType: string): Promise<boolean> {
    const rows = await tx
      .select({ id: steeringRules.id })
      .from(steeringRules)
      .where(and(eq(steeringRules.channelType, channelType), eq(steeringRules.source, "seed")))
      .limit(1);
    return rows.length > 0;
  }

  async insertSeedRule(
    tx: Transaction,
    params: {
      rule: string;
      category: string;
      channelType: string;
      priority: number;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(steeringRules)
        .values({
          rule: params.rule,
          category: params.category,
          source: "seed",
          status: "live",
          priority: params.priority,
          observationCount: 0,
          profileId: null,
          channelType: params.channelType,
        })
        .returning({ id: steeringRules.id }),
    );
  }

  // --- Evolution: correction extraction ---

  async getCorrections(tx: Transaction, scope: RuleScope): Promise<ReadonlyArray<ExtractionRule>> {
    const rows = await tx
      .select(EXTRACTION_RULE_COLUMNS)
      .from(steeringRules)
      .where(
        and(
          inArray(steeringRules.source, LEARNED_RULE_SOURCES),
          inArray(steeringRules.status, OBSERVER_STATUSES),
          visibleTo(scope),
        ),
      )
      .orderBy(asc(steeringRules.priority), asc(steeringRules.id));
    return rows.filter(isShown(scope)).map(toExtractionRule);
  }

  async getInstructionRules(
    tx: Transaction,
    scope: Pick<RuleScope, "profileId" | "userId">,
  ): Promise<ReadonlyArray<ExtractionRule>> {
    return tx
      .select(EXTRACTION_RULE_COLUMNS)
      .from(steeringRules)
      .where(
        and(
          liveInstructionRulesOf(scope.userId),
          or(isNull(steeringRules.profileId), eq(steeringRules.profileId, scope.profileId)),
        ),
      )
      .orderBy(asc(steeringRules.priority), asc(steeringRules.id))
      .then(R.map(toExtractionRule));
  }

  async hasInstructionRule(
    tx: Transaction,
    params: { userId: string; text: string; profileId: string; channelType: string | null },
  ): Promise<boolean> {
    const rows = await tx
      .select({ id: steeringRules.id })
      .from(steeringRules)
      .where(
        and(
          liveInstructionRulesOf(params.userId),
          textMatches(params.text),
          or(isNull(steeringRules.profileId), eq(steeringRules.profileId, params.profileId)),
          params.channelType === null
            ? isNull(steeringRules.channelType)
            : or(
                isNull(steeringRules.channelType),
                eq(steeringRules.channelType, params.channelType),
              ),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async wasRuleRetiredSince(
    tx: Transaction,
    params: {
      text: string;
      channelType: string | null;
      since: Date;
      scope: RuleScope;
    },
  ): Promise<boolean> {
    const rows = await tx
      .select({ source: steeringRules.source, origin: steeringRules.origin })
      .from(steeringRules)
      .where(
        and(
          eq(steeringRules.status, "retired"),
          gt(steeringRules.statedAt, params.since),
          textMatches(params.text),
          visibleTo(params.scope),
          params.channelType === null
            ? isNull(steeringRules.channelType)
            : eq(steeringRules.channelType, params.channelType),
        ),
      );
    return rows.some(isShown(params.scope));
  }

  async contradictLearningRule(
    tx: Transaction,
    params: { id: string; firstMessageId: string; saidAt: Date },
  ): Promise<ContradictionOutcome> {
    const learning = and(
      eq(steeringRules.id, params.id),
      eq(steeringRules.status, "learning"),
      inArray(steeringRules.source, LEARNED_RULE_SOURCES),
    );
    const isFirst = isNull(steeringRules.contradictedInTurnId);
    const isAnother = ne(steeringRules.contradictedInTurnId, params.firstMessageId);
    const record = { contradictedInTurnId: params.firstMessageId };
    const recorded = await tx
      .update(steeringRules)
      .set(record)
      .where(
        and(
          learning,
          gt(steeringRules.statedAt, params.saidAt),
          or(isFirst, and(isAnother, contradictedBy(tx, params.saidAt))),
        ),
      )
      .returning({ id: steeringRules.id });
    if (recorded.length > 0) return "recorded";
    const newest = and(learning, lte(steeringRules.statedAt, params.saidAt));
    const retired = await tx
      .update(steeringRules)
      .set({ ...retirement("contradicted"), ...record, statedAt: params.saidAt })
      .where(and(newest, isAnother))
      .returning({ id: steeringRules.id });
    if (retired.length > 0) return "retired";
    const reset = await tx
      .update(steeringRules)
      .set({ observationCount: 0, ...record, statedAt: params.saidAt })
      .where(and(newest, isFirst))
      .returning({ id: steeringRules.id });
    if (reset.length > 0) return "reset";
    const [applied] = await tx
      .select({ status: steeringRules.status, statedAt: steeringRules.statedAt })
      .from(steeringRules)
      .where(
        and(
          eq(steeringRules.id, params.id),
          eq(steeringRules.contradictedInTurnId, params.firstMessageId),
          inArray(steeringRules.source, LEARNED_RULE_SOURCES),
        ),
      );
    if (applied === undefined) return "unchanged";
    return match(applied.status)
      .with("learning", () => (applied.statedAt > params.saidAt ? "recorded" : "reset"))
      .with("retired", () => "retired" as const)
      .with("live", "disabled", (status) => {
        // The CHECK keeps a contradiction record to learning and retired rows.
        throw new Error(`steering rule ${params.id} is ${status} with a contradiction record`);
      })
      .exhaustive();
  }

  async getMemoryRules(
    tx: Transaction,
    scope: { profileIds: ReadonlyArray<string>; userId: string },
  ): Promise<ReadonlyArray<MemoryRule>> {
    const rows = await tx
      .select({
        rule: steeringRules.rule,
        profileId: steeringRules.profileId,
        source: steeringRules.source,
        origin: steeringRules.origin,
      })
      .from(steeringRules)
      .where(
        and(
          eq(steeringRules.status, "live"),
          eq(steeringRules.category, "memory"),
          scope.profileIds.length === 0
            ? isNull(steeringRules.profileId)
            : or(
                isNull(steeringRules.profileId),
                inArray(steeringRules.profileId, [...scope.profileIds]),
              ),
          ofUser(scope.userId),
        ),
      )
      .orderBy(...RULE_ORDER);
    return rows.map((r) => ({
      rule: r.rule,
      profileId: r.profileId,
      fromUser: r.source === "instruction",
      origin: LEARNED_RULE_SOURCES.includes(r.source) ? originFrom(r.origin) : null,
    }));
  }

  async upsertCorrection(
    tx: Transaction,
    params: {
      rule: string;
      category: string;
      profileId: string | null;
      userId: string;
      /** Whose words a new rule holds; an existing one keeps its own. */
      origin: MemoryOrigin;
      channelType?: string | null;
      saidAt: Date;
      existingRuleId?: string;
    },
  ): Promise<UpsertCorrectionResult> {
    if (params.existingRuleId) {
      // A learning rule graduates at its second observation, and leaves the
      // turn of its reset behind; a live one, an instruction included, is
      // reinforced in place. One statement, so `old` and `new` tell them apart.
      const graduates = sql`${steeringRules.status} = 'learning' AND ${steeringRules.observationCount} + 1 >= 2`;
      const [reinforced] = await tx
        .update(steeringRules)
        .set({
          observationCount: sql`${steeringRules.observationCount} + 1`,
          status: sql`CASE WHEN ${graduates} THEN 'live' ELSE ${steeringRules.status} END`,
          contradictedInTurnId: sql`CASE WHEN ${graduates} THEN NULL ELSE ${steeringRules.contradictedInTurnId} END`,
          statedAt: restatedAt(params.saidAt),
        })
        .where(
          and(
            eq(steeringRules.id, params.existingRuleId),
            inArray(steeringRules.status, OBSERVER_STATUSES),
            or(isNull(steeringRules.contradictedInTurnId), contradictedBy(tx, params.saidAt)),
          ),
        )
        .returning({
          id: steeringRules.id,
          promoted: sql<boolean>`(old.status = 'learning' AND new.status = 'live')`,
        });
      if (reinforced === undefined) return { kind: "stale" };
      return reinforced.promoted
        ? { kind: "promoted", id: reinforced.id }
        : { kind: "reinforced", id: reinforced.id };
    }

    const row = single(
      await tx
        .insert(steeringRules)
        .values({
          rule: params.rule,
          category: params.category,
          source: "correction",
          status: "learning",
          priority: 100,
          observationCount: 1,
          profileId: params.profileId,
          userId: params.userId,
          origin: recordedOrigin(params.origin),
          channelType: params.channelType ?? null,
          statedAt: params.saidAt,
        })
        .returning({ id: steeringRules.id }),
    );
    return { kind: "inserted", id: row.id };
  }

  async countLiveLearnedRules(tx: Transaction, scope: RuleScope): Promise<number> {
    const rows = await tx
      .select({ source: steeringRules.source, origin: steeringRules.origin })
      .from(steeringRules)
      .where(
        and(
          eq(steeringRules.status, "live"),
          inArray(steeringRules.source, LEARNED_RULE_SOURCES),
          visibleTo(scope),
        ),
      );
    return rows.filter(isShown(scope)).length;
  }

  async replaceRules(
    tx: Transaction,
    params: {
      oldIds: string[];
      newRule: {
        rule: string;
        category: string;
        profileId: string | null;
        userId: string | null;
        /** The recorded origin every rule of the group has (`recordedOrigin`). */
        origin: string | null;
        channelType: string | null;
        priority: number;
        observationCount: number;
      };
    },
  ): Promise<Result<{ id: string }, RuleGroupChanged>> {
    // A rule retired during consolidation's LLM call is never folded into a
    // live one: short of the whole group, the savepoint rolls the delete back.
    // A retirement committed after this snapshot fails the delete with 40001,
    // and the transactor's retry comes up short here.
    return inSavepoint(tx, async (sp) => {
      const deleted = await sp
        .delete(steeringRules)
        .where(
          and(
            inArray(steeringRules.id, params.oldIds),
            inArray(steeringRules.source, LEARNED_RULE_SOURCES),
            inArray(steeringRules.status, OBSERVER_STATUSES),
            sql`${steeringRules.userId} IS NOT DISTINCT FROM ${params.newRule.userId}::uuid`,
            sql`${steeringRules.origin} IS NOT DISTINCT FROM ${params.newRule.origin}::text`,
          ),
        )
        .returning({ statedAt: steeringRules.statedAt });
      const newest = R.firstBy(deleted, [(r) => r.statedAt, "desc"]);
      if (newest === undefined || deleted.length !== params.oldIds.length) {
        return err({
          kind: "rule_group_changed" as const,
          deleted: deleted.length,
        });
      }
      return ok(
        single(
          await sp
            .insert(steeringRules)
            .values({
              rule: params.newRule.rule,
              category: params.newRule.category,
              source: "evolution",
              status: "live",
              priority: params.newRule.priority,
              observationCount: params.newRule.observationCount,
              profileId: params.newRule.profileId,
              userId: params.newRule.userId,
              origin: params.newRule.origin,
              channelType: params.newRule.channelType,
              // The merged rule is as recent as its newest part, not as the merge.
              statedAt: newest.statedAt,
            })
            .returning({ id: steeringRules.id }),
        ),
      );
    });
  }

  async setInstructionRule(
    tx: Transaction,
    params: InstructionRuleParams,
  ): Promise<SetInstructionRuleResult> {
    assertChannelType(params.channelType);
    const [held] = await tx
      .select({ value: count() })
      .from(steeringRules)
      .where(liveInstructionRulesOf(params.userId));
    const live = held?.value ?? 0;
    let result: InstructionRuleRow;
    if (live >= INSTRUCTION_RULE_LIMIT) {
      const [existing] = await tx
        .select({ id: steeringRules.id, createdAt: steeringRules.createdAt })
        .from(steeringRules)
        .where(
          and(
            liveInstructionRulesOf(params.userId),
            textMatches(params.rule),
            inScope(params.profileId, params.channelType),
          ),
        );
      if (existing === undefined) return { kind: "at_limit", live };
      result = { kind: "existing", ...existing };
    } else {
      result = await upsertInstructionRule(tx, params);
    }
    await tx
      .update(steeringRules)
      // Not a contradiction's retirement: no turn recorded it.
      .set({ ...retirement("superseded"), ...NO_CONTRADICTION_MARKER })
      .where(
        and(
          inArray(steeringRules.source, LEARNED_RULE_SOURCES),
          inArray(steeringRules.status, OBSERVER_STATUSES),
          ofUser(params.userId),
          textMatches(params.rule),
          inScope(params.profileId, params.channelType),
        ),
      );
    return result;
  }

  async retireRulesByText(
    tx: Transaction,
    params: { text: string; scope: RuleScope; restricted: boolean },
  ): Promise<RetireRulesResult> {
    const { scope } = params;
    const matches = await tx
      .select({ ...RULE_MATCH_COLUMNS, origin: steeringRules.origin })
      .from(steeringRules)
      .where(
        and(
          textMatches(params.text),
          inArray(steeringRules.status, ["live", "retired"]),
          visibleTo(scope),
        ),
      )
      .orderBy(...RULE_ORDER);
    const shown = matches.filter(isShown(scope)).map(({ origin: _, ...m }): RuleMatch => m);
    const retired = await tx
      .update(steeringRules)
      // Not a contradiction's retirement: no turn recorded it.
      .set({ ...retirement("removed_by_user"), ...NO_CONTRADICTION_MARKER })
      .where(
        and(
          inArray(
            steeringRules.id,
            shown.map((m) => m.id),
          ),
          eq(steeringRules.status, "live"),
          inArray(steeringRules.source, REMOVABLE_RULE_SOURCES),
          params.restricted ? eq(steeringRules.profileId, scope.profileId) : undefined,
        ),
      )
      .returning(RULE_MATCH_COLUMNS);
    const retiredIds = new Set(retired.map((r) => r.id));
    const [alreadyRetired, notRemovable] = R.partition(
      shown.filter((m) => !retiredIds.has(m.id)),
      (m) => m.status === "retired",
    );
    return { retired, alreadyRetired, notRemovable };
  }

  async listRules(tx: Transaction, scope: RuleScope): Promise<RuleReview> {
    const live = await tx
      .select(REVIEWED_RULE_COLUMNS)
      .from(steeringRules)
      .where(and(eq(steeringRules.status, "live"), visibleTo(scope)))
      .orderBy(...RULE_ORDER);
    const learning = await tx
      .select(REVIEWED_RULE_COLUMNS)
      .from(steeringRules)
      .where(and(eq(steeringRules.status, "learning"), visibleTo(scope)))
      .orderBy(desc(steeringRules.id));
    const retired = await tx
      .select(REVIEWED_RULE_COLUMNS)
      .from(steeringRules)
      .where(and(eq(steeringRules.status, "retired"), visibleTo(scope)))
      .orderBy(desc(steeringRules.retractedAt), desc(steeringRules.id));
    const reviewed = (rows: typeof live): ReadonlyArray<ReviewedRule> =>
      rows
        .filter(isShown(scope))
        .map(({ origin: _, ...r }) => ({ ...r, section: ruleSection(r.source) }));
    return {
      live: R.sortBy(reviewed(live), (r) => RULE_SECTIONS.indexOf(r.section)),
      learning: reviewed(learning),
      retired: reviewed(retired).slice(0, RETIRED_RULES_LISTED),
    };
  }
}
