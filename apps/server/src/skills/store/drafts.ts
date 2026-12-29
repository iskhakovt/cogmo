import { and, asc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { SkillSpec } from "../draft/spec.js";
import type { SkillDraftState } from "../draft/state.js";
import {
  OPEN_SKILL_DRAFT,
  skillDeploys,
  type skillDraftBlockedReason,
  type skillDraftStatus,
  skillDrafts,
  skills,
} from "./schema.js";

export type SkillDraftStatus = (typeof skillDraftStatus.enumValues)[number];
export type SkillDraftBlockedReason = (typeof skillDraftBlockedReason.enumValues)[number];
export type SkillDraftRow = typeof skillDrafts.$inferSelect;

/** Whether a draft waits on its owner there; each entry to such a state grows `park_seq`. */
function isParked(status: SkillDraftStatus): boolean {
  return match(status)
    .with("specifying", "awaiting_approval", "blocked", () => true)
    .with("authoring", "registering", "live", "abandoned", () => false)
    .exhaustive();
}

/** Where a transition leads, with the reason a stop owes. */
export type SkillDraftTarget =
  | { state: Exclude<SkillDraftState, { status: "blocked" }> }
  | {
      state: Extract<SkillDraftState, { status: "blocked" }>;
      blockedReason: SkillDraftBlockedReason;
    };

/** What a transition writes beyond where the draft goes. */
type SkillDraftWrites = { spec: SkillSpec; idempotencyKey: string } | { attempt: number };

/** What a transition's caller read, which the row must still be at. */
export type SkillDraftAt = Pick<SkillDraftRow, "id" | "status" | "parkSeq" | "attempt">;

/** A draft that waits on its owner, as read. */
export type ParkedSkillDraft = SkillDraftAt & {
  state: Extract<SkillDraftState, { cardPostedAt: string | null }>;
};

export type SkillDraftTransition =
  | { kind: "transitioned"; draft: SkillDraftRow }
  | { kind: "stale"; status: SkillDraftStatus }
  | { kind: "not_found" };

export interface SkillDraftStore {
  /**
   * Insert a draft at `specifying`, keyed on its open name: `inserted` by this
   * call, or by an attempt of it before. `taken` is another call's, which won
   * the name.
   */
  insertDraft(
    tx: Transaction,
    params: {
      ownerUserId: string;
      channelType: string;
      platformAddress: string;
      spec: SkillSpec;
      idempotencyKey: string;
    },
  ): Promise<{ kind: "inserted" | "taken"; draft: SkillDraftRow }>;
  getDraft(tx: Transaction, id: string): Promise<SkillDraftRow | undefined>;
  getDraftByIdempotencyKey(tx: Transaction, key: string): Promise<SkillDraftRow | undefined>;
  /** The draft of `skillName` that has not ended; at most one. */
  getOpenDraftByName(tx: Transaction, skillName: string): Promise<SkillDraftRow | undefined>;
  /**
   * What keeps `skillName` from being a new skill's: a version that ever went
   * live, or a deploy waiting for approval. A name only ever denied is free.
   */
  findNameHolder(tx: Transaction, skillName: string): Promise<"went_live" | "pending" | undefined>;
  /** `ownerUserId`'s drafts that have not ended, by name. */
  listOpenDrafts(tx: Transaction, ownerUserId: string): Promise<readonly SkillDraftRow[]>;
  /** Every draft that has not ended, of those created before `createdBefore` where it is given. */
  listOpenDraftIds(
    tx: Transaction,
    bound?: { createdBefore: Date },
  ): Promise<ReadonlyArray<string>>;
  /** The draft that waits on `deployId`'s approval; at most one. */
  getDraftAwaiting(tx: Transaction, deployId: string): Promise<SkillDraftRow | undefined>;
  /**
   * Lock the draft where the caller read it, ahead of the writes its move
   * goes with. False when it has moved.
   */
  lockDraft(tx: Transaction, at: SkillDraftAt): Promise<boolean>;
  /**
   * Record that the card of the park the caller read is posted. False when the
   * draft has left that park, whose next card is still owed.
   */
  stampDraftCard(tx: Transaction, parked: ParkedSkillDraft, postedAt: Date): Promise<boolean>;
  /**
   * One conditional UPDATE from what the caller read, `park_seq` growing where
   * `to` is parked. A revision also writes the new spec with its call's key,
   * and the admission of a task the draft's `attempt`.
   */
  transitionDraft(
    tx: Transaction,
    from: SkillDraftAt,
    to: SkillDraftTarget,
    also?: SkillDraftWrites,
  ): Promise<SkillDraftTransition>;
}

function isAt(at: SkillDraftAt) {
  return and(
    eq(skillDrafts.id, at.id),
    eq(skillDrafts.status, at.status),
    eq(skillDrafts.parkSeq, at.parkSeq),
    eq(skillDrafts.attempt, at.attempt),
  );
}

export class DrizzleSkillDraftStore implements SkillDraftStore {
  async insertDraft(
    tx: Transaction,
    params: Parameters<SkillDraftStore["insertDraft"]>[1],
  ): ReturnType<SkillDraftStore["insertDraft"]> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(skillDrafts)
      .values({
        ...params,
        skillName: params.spec.manifest.name,
        status: "specifying",
        attempt: 0,
        parkSeq: 0,
        state: { status: "specifying", cardPostedAt: null },
        transitionedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: skillDrafts.skillName,
        targetWhere: OPEN_SKILL_DRAFT,
        set: { skillName: params.spec.manifest.name },
      })
      .returning();
    const draft = single(rows);
    return {
      kind: draft.idempotencyKey === params.idempotencyKey ? "inserted" : "taken",
      draft,
    };
  }

  async getDraft(tx: Transaction, id: string): Promise<SkillDraftRow | undefined> {
    const rows = await tx.select().from(skillDrafts).where(eq(skillDrafts.id, id)).limit(1);
    return rows[0];
  }

  async getDraftByIdempotencyKey(tx: Transaction, key: string): Promise<SkillDraftRow | undefined> {
    const rows = await tx
      .select()
      .from(skillDrafts)
      .where(eq(skillDrafts.idempotencyKey, key))
      .limit(1);
    return rows[0];
  }

  async getOpenDraftByName(tx: Transaction, skillName: string): Promise<SkillDraftRow | undefined> {
    const rows = await tx
      .select()
      .from(skillDrafts)
      .where(
        and(
          eq(skillDrafts.skillName, skillName),
          notInArray(skillDrafts.status, ["live", "abandoned"]),
        ),
      )
      .limit(1);
    return rows[0];
  }

  async findNameHolder(
    tx: Transaction,
    skillName: string,
  ): Promise<"went_live" | "pending" | undefined> {
    const rows = await tx
      .selectDistinct({ status: skillDeploys.status })
      .from(skillDeploys)
      .innerJoin(skills, eq(skills.id, skillDeploys.skillId))
      .where(
        and(
          eq(skills.name, skillName),
          inArray(skillDeploys.status, ["live", "rolled_back", "pending_approval"]),
        ),
      );
    if (rows.length === 0) return undefined;
    return rows.some(({ status }) => status !== "pending_approval") ? "went_live" : "pending";
  }

  async listOpenDrafts(tx: Transaction, ownerUserId: string): Promise<readonly SkillDraftRow[]> {
    return tx
      .select()
      .from(skillDrafts)
      .where(
        and(
          eq(skillDrafts.ownerUserId, ownerUserId),
          notInArray(skillDrafts.status, ["live", "abandoned"]),
        ),
      )
      .orderBy(asc(skillDrafts.skillName));
  }

  async listOpenDraftIds(
    tx: Transaction,
    bound?: { createdBefore: Date },
  ): Promise<ReadonlyArray<string>> {
    const rows = await tx
      .select({ id: skillDrafts.id })
      .from(skillDrafts)
      .where(
        and(
          notInArray(skillDrafts.status, ["live", "abandoned"]),
          bound && lt(skillDrafts.createdAt, bound.createdBefore),
        ),
      )
      .orderBy(asc(skillDrafts.id));
    return rows.map(({ id }) => id);
  }

  async getDraftAwaiting(tx: Transaction, deployId: string): Promise<SkillDraftRow | undefined> {
    const rows = await tx
      .select()
      .from(skillDrafts)
      .where(
        and(
          eq(skillDrafts.status, "awaiting_approval"),
          eq(sql<string>`${skillDrafts.state}->>'deployId'`, deployId),
        ),
      )
      .limit(1);
    return rows[0];
  }

  async lockDraft(tx: Transaction, at: SkillDraftAt): Promise<boolean> {
    const rows = await tx
      .select({ id: skillDrafts.id })
      .from(skillDrafts)
      .where(isAt(at))
      .for("update");
    return rows.length > 0;
  }

  async stampDraftCard(
    tx: Transaction,
    parked: ParkedSkillDraft,
    postedAt: Date,
  ): Promise<boolean> {
    const rows = await tx
      .update(skillDrafts)
      .set({ state: { ...parked.state, cardPostedAt: postedAt.toISOString() } })
      .where(isAt(parked))
      .returning({ id: skillDrafts.id });
    return rows.length > 0;
  }

  async transitionDraft(
    tx: Transaction,
    from: SkillDraftAt,
    to: SkillDraftTarget,
    also?: SkillDraftWrites,
  ): Promise<SkillDraftTransition> {
    const rows = await tx
      .update(skillDrafts)
      .set({
        status: to.state.status,
        state: to.state,
        blockedReason: "blockedReason" in to ? to.blockedReason : null,
        transitionedAt: new Date(),
        ...(isParked(to.state.status) && { parkSeq: from.parkSeq + 1 }),
        ...also,
      })
      .where(isAt(from))
      .returning();
    const draft = rows[0];
    if (draft !== undefined) return { kind: "transitioned", draft };
    const now = await this.getDraft(tx, from.id);
    return now === undefined ? { kind: "not_found" } : { kind: "stale", status: now.status };
  }
}
