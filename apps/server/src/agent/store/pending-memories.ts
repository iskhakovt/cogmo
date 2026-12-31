import { and, asc, count, eq, inArray, isNull, notExists, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { originColumns, originFrom } from "./memory-origin.js";
import { pendingMemories, profiles } from "./schema.js";

/** Mirrors the `pending_memory_source` PG enum. */
export type PendingMemorySource = "live_retain" | "migration" | "skill";

/** The sources that name no skill. */
type UnnamedMemorySource = Exclude<PendingMemorySource, "skill">;

/** A skill's write: a `skill` row names its skill. */
export interface SkillMemoryWriter {
  source: "skill";
  skillName: string;
}

/**
 * What staged a pending row. Only a `skill` row names a skill
 * (`chk_pending_memories_skill_name`).
 */
export type PendingMemoryWriter = { source: UnnamedMemorySource } | SkillMemoryWriter;

/**
 * A memory write awaiting Observer classification before retention to
 * Hindsight. `origin` is whose words it holds, as recorded when it was
 * staged; `unknown` on a row older than that record. `profileId` is the staging profile, whose
 * `memory`-category rules the drain applies; null where it has none or it
 * belongs to another user.
 * `skillName` names the staging skill on a `skill` row and is null otherwise.
 */
export interface PendingMemory {
  id: string;
  content: string;
  context: string | null;
  source: PendingMemorySource;
  profileId: string | null;
  origin: MemoryOrigin;
  skillName: string | null;
  createdAt: Date;
}

/** Which of a user's pending rows a read takes. */
export interface PendingMemoryFilter {
  /** Only rows staged by this profile. */
  stagedBy?: string;
  /** Only rows of these sources. */
  sources?: ReadonlyArray<PendingMemorySource>;
  /** Only these rows. */
  ids?: ReadonlyArray<string>;
}

/**
 * A user's pending rows, narrowed by `filter`, without those a private profile
 * staged: they never leave the table for the shared memory bank.
 */
function pendingRowsOf(
  tx: Transaction,
  userId: string,
  filter: PendingMemoryFilter | undefined,
): SQL | undefined {
  const stagers = alias(profiles, "stagers");
  return and(
    eq(pendingMemories.userId, userId),
    notExists(
      tx
        .select({ id: stagers.id })
        .from(stagers)
        .where(and(eq(stagers.id, pendingMemories.profileId), eq(stagers.private, true))),
    ),
    filter?.stagedBy === undefined ? undefined : eq(pendingMemories.profileId, filter.stagedBy),
    filter?.sources === undefined
      ? undefined
      : inArray(pendingMemories.source, [...filter.sources]),
    filter?.ids === undefined ? undefined : inArray(pendingMemories.id, [...filter.ids]),
  );
}

/** The `pending_memories` rows: memory writes staged for Observer classification. */
export interface PendingMemoryStore {
  /**
   * Insert a single row into the staging table. Returns the new row id.
   *
   * `profileId` is the profile that staged the row, null where there is none,
   * and `origin` whose words it holds. A `skill` row names
   * its skill in `skillName`, and no other source carries one
   * (`chk_pending_memories_skill_name`).
   */
  stagePendingMemory(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string | null;
      origin: MemoryOrigin;
      content: string;
      context?: string;
    } & PendingMemoryWriter,
  ): Promise<{ id: string }>;

  /**
   * Read pending rows for a user, oldest first (FIFO drain order). A row a
   * private profile staged is never returned, by id either.
   *
   * `limit` caps the result size — the drain passes a bounded value
   * so one pass stays small. Omit to read every pending row (tests, ad-hoc tooling).
   * `filter` narrows the rows before the limit applies.
   */
  getPendingMemories(
    tx: Transaction,
    userId: string,
    limit?: number,
    filter?: PendingMemoryFilter,
  ): Promise<ReadonlyArray<PendingMemory>>;

  /** Count the user's pending rows `getPendingMemories` would read, before its limit. */
  countPendingMemories(
    tx: Transaction,
    userId: string,
    filter?: PendingMemoryFilter,
  ): Promise<number>;

  /** Delete pending rows by id. Used by the Observer drain step after successful retain. */
  deletePendingMemories(tx: Transaction, ids: ReadonlyArray<string>): Promise<void>;
}

export class DrizzlePendingMemoryStore implements PendingMemoryStore {
  async stagePendingMemory(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string | null;
      origin: MemoryOrigin;
      content: string;
      context?: string;
    } & PendingMemoryWriter,
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(pendingMemories)
        .values({
          userId: params.userId,
          profileId: params.profileId,
          ...originColumns(params.origin),
          content: params.content,
          context: params.context ?? null,
          source: params.source,
          skillName: params.source === "skill" ? params.skillName : null,
        })
        .returning({ id: pendingMemories.id }),
    );
  }

  async countPendingMemories(
    tx: Transaction,
    userId: string,
    filter?: PendingMemoryFilter,
  ): Promise<number> {
    const rows = await tx
      .select({ value: count() })
      .from(pendingMemories)
      .where(pendingRowsOf(tx, userId, filter));
    return rows[0]?.value ?? 0;
  }

  async getPendingMemories(
    tx: Transaction,
    userId: string,
    limit?: number,
    filter?: PendingMemoryFilter,
  ): Promise<ReadonlyArray<PendingMemory>> {
    const stagingProfiles = alias(profiles, "staging_profiles");
    // LEFT, so a row without a staging profile still drains.
    const base = tx
      .select({
        id: pendingMemories.id,
        content: pendingMemories.content,
        context: pendingMemories.context,
        source: pendingMemories.source,
        profileId: stagingProfiles.id,
        origin: pendingMemories.origin,
        profileClass: pendingMemories.profileClass,
        skillName: pendingMemories.skillName,
        createdAt: pendingMemories.createdAt,
      })
      .from(pendingMemories)
      // The staging profile, whose memory rules the drain applies: the user's
      // own or an org profile (`user_id` NULL). The foreign key doesn't check
      // the owner, so a row that points at another user's profile joins none.
      .leftJoin(
        stagingProfiles,
        and(
          eq(stagingProfiles.id, pendingMemories.profileId),
          or(isNull(stagingProfiles.userId), eq(stagingProfiles.userId, pendingMemories.userId)),
        ),
      )
      .where(pendingRowsOf(tx, userId, filter))
      // Secondary sort by id breaks createdAt ties — bulk inserts share a
      // timestamp, but UUIDv7 ids are time-ordered, so the tiebreak preserves
      // insertion order for callers that care (drain FIFO, tests).
      .orderBy(asc(pendingMemories.createdAt), asc(pendingMemories.id));
    const rows = await (limit !== undefined ? base.limit(limit) : base);
    return rows.map(({ origin, profileClass, ...row }) => ({
      ...row,
      origin: originFrom({ origin, profileClass }),
    }));
  }

  async deletePendingMemories(tx: Transaction, ids: ReadonlyArray<string>): Promise<void> {
    if (ids.length === 0) return;
    await tx.delete(pendingMemories).where(inArray(pendingMemories.id, [...ids]));
  }
}
