import { and, eq, lt, max } from "drizzle-orm";
import * as R from "remeda";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import {
  type CutoverKindValue,
  type CutoverStatusValue,
  messages,
  orchestrationCutovers,
} from "./schema.js";

/** A deployment's move between orchestration engines (design/orchestration-temporal.md → Cutover). */
export interface Cutover {
  id: string;
  status: CutoverStatusValue;
  createdAt: Date;
}

/** Whether `completeCutover` moved the row, or the status it found instead. */
export type CutoverTransition =
  { kind: "transitioned" } | { kind: "stale"; status: CutoverStatusValue };

export interface CutoverStore {
  /**
   * The row of `kind`, inserted in `rearming` when there is none. A keyed
   * insert (`.agents/rules/store-pattern.md` → Keyed inserts), so a concurrent
   * boot lands on the winner's row.
   */
  insertOrReadCutover(tx: Transaction, kind: CutoverKindValue): Promise<Cutover>;

  /**
   * The row's status, held `FOR SHARE`: the row can't leave it before this
   * transaction ends. A status written since the snapshot raises `40001`.
   */
  shareCutoverStatus(tx: Transaction, id: string): Promise<CutoverStatusValue>;

  /** `rearming → done`, conditional on the row still being `rearming`. */
  completeCutover(tx: Transaction, id: string): Promise<CutoverTransition>;

  /**
   * The stop's proxy: the newest `created_at` among `inbound_messages` and
   * `messages` strictly before `before`, or `null` when neither has a row
   * before it.
   */
  findCutoverStop(tx: Transaction, before: Date): Promise<Date | null>;
}

export class DrizzleCutoverStore implements CutoverStore {
  async insertOrReadCutover(tx: Transaction, kind: CutoverKindValue): Promise<Cutover> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts. The
    // no-op SET leaves the status a previous boot wrote.
    const rows = await tx
      .insert(orchestrationCutovers)
      .values({ kind, status: "rearming" })
      .onConflictDoUpdate({ target: orchestrationCutovers.kind, set: { kind } })
      .returning({
        id: orchestrationCutovers.id,
        status: orchestrationCutovers.status,
        createdAt: orchestrationCutovers.createdAt,
      });
    return single(rows);
  }

  async shareCutoverStatus(tx: Transaction, id: string): Promise<CutoverStatusValue> {
    const rows = await tx
      .select({ status: orchestrationCutovers.status })
      .from(orchestrationCutovers)
      .where(eq(orchestrationCutovers.id, id))
      .for("share");
    return single(rows).status;
  }

  async completeCutover(tx: Transaction, id: string): Promise<CutoverTransition> {
    const moved = await tx
      .update(orchestrationCutovers)
      .set({ status: "done" })
      .where(and(eq(orchestrationCutovers.id, id), eq(orchestrationCutovers.status, "rearming")))
      .returning({ id: orchestrationCutovers.id });
    if (moved.length > 0) return { kind: "transitioned" };
    const rows = await tx
      .select({ status: orchestrationCutovers.status })
      .from(orchestrationCutovers)
      .where(eq(orchestrationCutovers.id, id));
    return { kind: "stale", status: single(rows).status };
  }

  async findCutoverStop(tx: Transaction, before: Date): Promise<Date | null> {
    const [inbound] = await tx
      .select({ newest: max(inboundMessages.createdAt) })
      .from(inboundMessages)
      .where(lt(inboundMessages.createdAt, before));
    const [message] = await tx
      .select({ newest: max(messages.createdAt) })
      .from(messages)
      .where(lt(messages.createdAt, before));
    const newest = [inbound?.newest, message?.newest].filter(R.isNonNullish);
    return R.firstBy(newest, [(at) => at.getTime(), "desc"]) ?? null;
  }
}
