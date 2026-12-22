import { and, asc, eq, gt, max, sql } from "drizzle-orm";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { STARTED_RUN_BOUND_MS } from "../wall-clock.js";
import {
  egressCaGenerations,
  type egressCaStatus,
  PENDING_EGRESS,
  skillEgress,
  type skillEgressClass,
  type skillEgressFailureReason,
  skillRuns,
  skills,
} from "./schema.js";

export type SkillEgressClass = (typeof skillEgressClass.enumValues)[number];
type EgressCaStatus = (typeof egressCaStatus.enumValues)[number];
export type SkillEgressFailureReason = (typeof skillEgressFailureReason.enumValues)[number];

/** A request, whatever becomes of it. */
export interface EgressRequestRow {
  runId: string;
  credentialClass: SkillEgressClass;
  method: string;
  origin: string;
  path: string;
  requestBytes: number;
}

/** How a request ended, as the columns `chk_skill_egress_*` pin. */
export type EgressEnd =
  | { outcome: "forwarded" | "shadowed"; status: number; responseBytes: number }
  | {
      outcome: "denied" | "failed";
      failureReason: SkillEgressFailureReason;
      status: number | null;
      responseBytes: number;
    };

/** Whether a credential's run is where its class is admitted. */
export type EgressRun =
  | { kind: "missing" }
  | { kind: "not_admitted" }
  | { kind: "admitted"; skillName: string; gitSha: string; shadow: boolean };

export interface EgressCaGeneration {
  generation: number;
  secretName: string;
}

/** A generation whose certificate a session still trusts: not `retired`. */
export interface TrustedCaGeneration extends EgressCaGeneration {
  status: Exclude<EgressCaStatus, "retired">;
}

/** What minting a generation came to. */
export type CaInsert = ({ kind: "inserted" } & EgressCaGeneration) | { kind: "retiring_exists" };

/** `skill_egress`, `egress_ca_generations`, and the runs the proxy admits. */
export interface SkillEgressStore {
  /**
   * The run a credential names, admitted for `run` while it is `dispatched`
   * and before its deadline, and for `populate` while it is `started` and
   * younger than {@link STARTED_RUN_BOUND_MS}, by the database's clock.
   */
  getEgressRun(
    tx: Transaction,
    subject: { class: SkillEgressClass; runId: string },
  ): Promise<EgressRun>;

  /** Insert a request about to be forwarded, `pending`; returns its id. */
  beginEgress(tx: Transaction, request: EgressRequestRow): Promise<string>;
  /** `pending` → its end. Returns whether the row was pending. */
  completeEgress(tx: Transaction, id: string, end: EgressEnd): Promise<boolean>;
  /** Insert a request the proxy answered itself. */
  insertEndedEgress(tx: Transaction, request: EgressRequestRow, end: EgressEnd): Promise<void>;
  /**
   * Every `pending` row → `failed: process_lost`; returns how many. The caller
   * holds the proxy lock and forwards nothing yet, so their holder is gone.
   */
  failLostEgress(tx: Transaction): Promise<number>;

  getActiveCa(tx: Transaction): Promise<EgressCaGeneration | null>;
  /** Every generation not `retired`, oldest first. */
  listTrustedCas(tx: Transaction): Promise<TrustedCaGeneration[]>;
  /**
   * Insert the next generation as `active`, the one before it `retiring`.
   * Refused while a `retiring` one exists. The caller holds the bootstrap
   * lock, so nobody else reads the same last generation.
   */
  insertCa(tx: Transaction, secretNameOf: (generation: number) => string): Promise<CaInsert>;
  /** `retiring` → `retired`. */
  retireCa(tx: Transaction): Promise<void>;
}

export class DrizzleSkillEgressStore implements SkillEgressStore {
  async getEgressRun(
    tx: Transaction,
    subject: { class: SkillEgressClass; runId: string },
  ): Promise<EgressRun> {
    const admitted = match(subject.class)
      .with("run", () =>
        and(eq(skillRuns.recoveryPoint, "dispatched"), gt(skillRuns.deadlineAt, sql`now()`)),
      )
      .with("populate", () =>
        and(
          eq(skillRuns.recoveryPoint, "started"),
          gt(
            skillRuns.createdAt,
            sql`now() - make_interval(secs => ${STARTED_RUN_BOUND_MS / 1000})`,
          ),
        ),
      )
      .exhaustive();
    const [row] = await tx
      .select({
        skillName: skills.name,
        gitSha: skillRuns.gitSha,
        shadow: skillRuns.shadow,
        admitted: sql<boolean>`${admitted}`,
      })
      .from(skillRuns)
      .innerJoin(skills, eq(skills.id, skillRuns.skillId))
      .where(eq(skillRuns.id, subject.runId));
    if (row === undefined) return { kind: "missing" };
    const { gitSha, skillName, shadow } = row;
    if (!row.admitted || gitSha === null) return { kind: "not_admitted" };
    return { kind: "admitted", skillName, gitSha, shadow };
  }

  async beginEgress(tx: Transaction, request: EgressRequestRow): Promise<string> {
    return single(
      await tx
        .insert(skillEgress)
        .values({ ...request, outcome: "pending" })
        .returning({ id: skillEgress.id }),
    ).id;
  }

  async completeEgress(tx: Transaction, id: string, end: EgressEnd): Promise<boolean> {
    const completed = await tx
      .update(skillEgress)
      .set(end)
      .where(and(eq(skillEgress.id, id), eq(skillEgress.outcome, "pending")))
      .returning({ id: skillEgress.id });
    return completed.length > 0;
  }

  async insertEndedEgress(
    tx: Transaction,
    request: EgressRequestRow,
    end: EgressEnd,
  ): Promise<void> {
    await tx.insert(skillEgress).values({ ...request, ...end });
  }

  async failLostEgress(tx: Transaction): Promise<number> {
    const lost = await tx
      .update(skillEgress)
      .set({ outcome: "failed", failureReason: "process_lost" })
      .where(PENDING_EGRESS)
      .returning({ id: skillEgress.id });
    return lost.length;
  }

  async getActiveCa(tx: Transaction): Promise<EgressCaGeneration | null> {
    const [row] = await tx
      .select({
        generation: egressCaGenerations.generation,
        secretName: egressCaGenerations.secretName,
      })
      .from(egressCaGenerations)
      .where(eq(egressCaGenerations.status, "active"));
    return row ?? null;
  }

  async listTrustedCas(tx: Transaction): Promise<TrustedCaGeneration[]> {
    const rows = await tx
      .select({
        generation: egressCaGenerations.generation,
        secretName: egressCaGenerations.secretName,
        status: egressCaGenerations.status,
      })
      .from(egressCaGenerations)
      .orderBy(asc(egressCaGenerations.generation));
    return rows.flatMap(({ status, ...row }) => (status === "retired" ? [] : [{ ...row, status }]));
  }

  async insertCa(tx: Transaction, secretNameOf: (generation: number) => string): Promise<CaInsert> {
    const retiring = await tx
      .select({ id: egressCaGenerations.id })
      .from(egressCaGenerations)
      .where(eq(egressCaGenerations.status, "retiring"));
    if (retiring.length > 0) return { kind: "retiring_exists" };
    const last = single(
      await tx
        .select({ generation: max(egressCaGenerations.generation) })
        .from(egressCaGenerations),
    ).generation;
    await tx
      .update(egressCaGenerations)
      .set({ status: "retiring" })
      .where(eq(egressCaGenerations.status, "active"));
    const generation = (last ?? 0) + 1;
    const inserted = { generation, secretName: secretNameOf(generation) };
    await tx.insert(egressCaGenerations).values({ ...inserted, status: "active" });
    return { kind: "inserted", ...inserted };
  }

  async retireCa(tx: Transaction): Promise<void> {
    await tx
      .update(egressCaGenerations)
      .set({ status: "retired" })
      .where(eq(egressCaGenerations.status, "retiring"));
  }
}
