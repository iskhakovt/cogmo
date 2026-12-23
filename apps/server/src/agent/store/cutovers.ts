import { and, eq, lt, max, ne } from "drizzle-orm";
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

/** A handover of this database's work to a Temporal namespace (design/temporal-rebuild.md → The unit). */
export interface Cutover {
  id: string;
  kind: CutoverKindValue;
  status: CutoverStatusValue;
  namespaceId: string;
  createdAt: Date;
}

/** The handover in force: the one row in `rearming` or `done`. */
export interface CurrentCutover extends Cutover {
  status: Exclude<CutoverStatusValue, "superseded">;
}

/** Whether a conditional move of a row happened, or the status it found instead. */
export type CutoverTransition =
  { kind: "transitioned" } | { kind: "stale"; status: CutoverStatusValue };

export interface CutoverStore {
  /**
   * The current row, inserted in `rearming` as the `inngest_to_temporal`
   * handover to `namespaceId` when the table is empty. A concurrent boot lands
   * on the winner's row.
   */
  insertOrReadCutover(tx: Transaction, namespaceId: string): Promise<CurrentCutover>;

  /** The current row; undefined on a database whose work no boot has handed over. */
  findCurrentCutover(tx: Transaction): Promise<CurrentCutover | undefined>;

  /** The row that names `namespaceId`, whatever its status. */
  findCutoverTo(tx: Transaction, namespaceId: string): Promise<Cutover | undefined>;

  /**
   * `from → superseded`, conditional on the row still being `from`. The
   * transaction that supersedes a row inserts the next.
   */
  supersedeCutover(
    tx: Transaction,
    id: string,
    from: CurrentCutover["status"],
  ): Promise<CutoverTransition>;

  /**
   * A `temporal_rebuild` row in `rearming` that names `namespaceId`; undefined,
   * with nothing written, when a row names it already or another is current.
   */
  insertRebuild(tx: Transaction, namespaceId: string): Promise<Cutover | undefined>;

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

const CUTOVER = {
  id: orchestrationCutovers.id,
  kind: orchestrationCutovers.kind,
  status: orchestrationCutovers.status,
  namespaceId: orchestrationCutovers.namespaceId,
  createdAt: orchestrationCutovers.createdAt,
};

export class DrizzleCutoverStore implements CutoverStore {
  async insertOrReadCutover(tx: Transaction, namespaceId: string): Promise<CurrentCutover> {
    await this.#insert(tx, "inngest_to_temporal", namespaceId);
    const current = await this.findCurrentCutover(tx);
    // Every move out of current inserts the next row in its transaction.
    if (current === undefined) throw new Error("orchestration_cutovers has rows and none current");
    return current;
  }

  async findCurrentCutover(tx: Transaction): Promise<CurrentCutover | undefined> {
    const rows = await tx
      .select(CUTOVER)
      .from(orchestrationCutovers)
      .where(ne(orchestrationCutovers.status, "superseded"));
    return rows.find((row): row is CurrentCutover => row.status !== "superseded");
  }

  async findCutoverTo(tx: Transaction, namespaceId: string): Promise<Cutover | undefined> {
    const [row] = await tx
      .select(CUTOVER)
      .from(orchestrationCutovers)
      .where(eq(orchestrationCutovers.namespaceId, namespaceId));
    return row;
  }

  async supersedeCutover(
    tx: Transaction,
    id: string,
    from: CurrentCutover["status"],
  ): Promise<CutoverTransition> {
    return this.#move(tx, id, from, "superseded");
  }

  async insertRebuild(tx: Transaction, namespaceId: string): Promise<Cutover | undefined> {
    return this.#insert(tx, "temporal_rebuild", namespaceId);
  }

  /**
   * A `rearming` row, or nothing on a conflict. `DO NOTHING` names no target,
   * so it takes each of the table's unique indexes; a conflict with a row
   * committed since the snapshot raises `40001`, which the transactor retries.
   */
  async #insert(
    tx: Transaction,
    kind: CutoverKindValue,
    namespaceId: string,
  ): Promise<Cutover | undefined> {
    const [row] = await tx
      .insert(orchestrationCutovers)
      .values({ kind, status: "rearming", namespaceId })
      .onConflictDoNothing()
      .returning(CUTOVER);
    return row;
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
    return this.#move(tx, id, "rearming", "done");
  }

  async #move(
    tx: Transaction,
    id: string,
    from: CurrentCutover["status"],
    to: CutoverStatusValue,
  ): Promise<CutoverTransition> {
    const moved = await tx
      .update(orchestrationCutovers)
      .set({ status: to })
      .where(and(eq(orchestrationCutovers.id, id), eq(orchestrationCutovers.status, from)))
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
