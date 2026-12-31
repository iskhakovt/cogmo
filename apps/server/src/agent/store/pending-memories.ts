import { and, asc, count, eq, inArray, isNull, notExists, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type MemoryOrigin, originOf } from "../memory-tags.js";
import { pendingMemories, profiles } from "./schema.js";

/** Mirrors the `pending_memory_source` PG enum. */
export type PendingMemorySource = "live_retain" | "migration" | "skill";

/** The sources that name no skill. */
type UnnamedMemorySource = Exclude<PendingMemorySource, "skill">;

/** A skill's write: a `skill` row names its skill. */
export interface SkillMemoryOrigin {
  source: "skill";
  skillName: string;
}

/**
 * Who staged a pending row. Only a `skill` row names a skill
 * (`chk_pending_memories_skill_name`).
 */
export type PendingMemoryOrigin = { source: UnnamedMemorySource } | SkillMemoryOrigin;

/**
 * A memory write awaiting Observer classification before retention to
 * Hindsight. `origin` is the staging profile's, read with a JOIN on
 * `profiles`. It is `unknown` where the row names no profile that could say:
 * a `migration` row, one whose staging profile was deleted (`profile_id` SET
 * NULL), or one that points at another user's. `profileId` is the staging profile, whose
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
   * `profileId` is the profile that staged the row, whose class is the fact's
   * origin. Pass `null` where there is none: the origin is then unknown. A `skill` row names
   * its skill in `skillName`, and no other source carries one
   * (`chk_pending_memories_skill_name`).
   */
  stagePendingMemory(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string | null;
      content: string;
      context?: string;
    } & PendingMemoryOrigin,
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
      content: string;
      context?: string;
    } & PendingMemoryOrigin,
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(pendingMemories)
        .values({
          userId: params.userId,
          profileId: params.profileId,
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
        profileClass: stagingProfiles.profileClass,
        skillName: pendingMemories.skillName,
        createdAt: pendingMemories.createdAt,
      })
      .from(pendingMemories)
      // The staging profile, whose memory rules the drain applies and whose
      // class is the row's origin: the user's own or an org profile (`user_id`
      // NULL, which has no class). The foreign key doesn't check the owner, so
      // a row that points at another user's profile joins none.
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
    return rows.map(({ profileClass, ...row }) => ({
      ...row,
      origin: row.profileId === null ? { kind: "unknown" } : originOf(profileClass),
    }));
  }

  async deletePendingMemories(tx: Transaction, ids: ReadonlyArray<string>): Promise<void> {
    if (ids.length === 0) return;
    await tx.delete(pendingMemories).where(inArray(pendingMemories.id, [...ids]));
  }
}
