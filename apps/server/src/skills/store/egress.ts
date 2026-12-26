import { and, asc, eq, gt, inArray, lt, max, ne, sql } from "drizzle-orm";
import * as R from "remeda";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { EgressBindings } from "../egress/secret-placement.js";
import { STARTED_RUN_BOUND_MS } from "../wall-clock.js";
import {
  egressCaGenerations,
  type egressCaStatus,
  PENDING_EGRESS,
  skillEgress,
  type skillEgressFailureReason,
  type skillRegisterPhase,
  skillRegisterSessions,
  skillRuns,
  skills,
} from "./schema.js";

type EgressCaStatus = (typeof egressCaStatus.enumValues)[number];
export type SkillEgressFailureReason = (typeof skillEgressFailureReason.enumValues)[number];

export type SkillRegisterPhase = (typeof skillRegisterPhase.enumValues)[number];

/** Whose request it is, as `chk_skill_egress_subject` and `chk_skill_egress_class_subject` pin. */
export type EgressRowSubject =
  | { credentialClass: "run" | "populate"; runId: string }
  | { credentialClass: "verify_install" | "verify_code"; registerSessionId: string };

/** A request, whatever becomes of it. */
export type EgressRequestRow = EgressRowSubject & {
  method: string;
  origin: string;
  path: string;
  requestBytes: number;
  /** Null when the request named no bound secret. */
  bindings: EgressBindings | null;
};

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

/** Whether a register's session row is where a credential's class is admitted. */
export type EgressRegisterSession =
  | { kind: "missing" }
  | { kind: "not_admitted" }
  | { kind: "admitted"; skillName: string; tipSha: string };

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

/** The live phases of a register's sessions. */
type LiveRegisterPhase = Exclude<SkillRegisterPhase, "done">;

/**
 * How long a phase admits its credential when nothing ends it, past what its
 * sessions may take (design/skills.md → Egress proxy → Draftless register
 * phases).
 */
const REGISTER_PHASE_BOUND_MINUTES: Readonly<Record<LiveRegisterPhase, number>> = {
  register_install: 12,
  register_code: 15,
};

/** A phase's end, by the clock admission compares it with. */
function phaseEnd(phase: LiveRegisterPhase) {
  return sql`now() + make_interval(mins => ${REGISTER_PHASE_BOUND_MINUTES[phase]})`;
}

/** `skill_egress`, `egress_ca_generations`, and the runs and register sessions the proxy admits. */
export interface SkillEgressStore {
  /**
   * The run a credential names, admitted for `run` while it is `dispatched`
   * and before its deadline, and for `populate` while it is `started` and
   * younger than {@link STARTED_RUN_BOUND_MS}, by the database's clock.
   */
  getEgressRun(
    tx: Transaction,
    subject: { class: "run" | "populate"; runId: string },
  ): Promise<EgressRun>;

  /** Insert a register's session at `register_install`; returns its id. */
  insertRegisterSession(
    tx: Transaction,
    session: { skillName: string; tipSha: string },
  ): Promise<string>;
  /** `register_install` → `register_code`. Returns whether the row was at `register_install`. */
  startRegisterCode(tx: Transaction, id: string): Promise<boolean>;
  /** Either live phase → `done`. Returns whether the row was at one. */
  endRegisterSession(tx: Transaction, id: string): Promise<boolean>;
  /** The register's session a credential names, admitted at `phase` until it expires. */
  getEgressRegisterSession(
    tx: Transaction,
    subject: { phase: LiveRegisterPhase; registerSessionId: string },
  ): Promise<EgressRegisterSession>;

  /** Insert a request about to be forwarded, `pending`; returns its id. */
  beginEgress(tx: Transaction, request: EgressRequestRow): Promise<string>;
  /** `pending` → its end. Returns whether the row was pending. */
  completeEgress(tx: Transaction, id: string, end: EgressEnd): Promise<boolean>;
  /** Insert a request the proxy answered itself. */
  insertEndedEgress(tx: Transaction, request: EgressRequestRow, end: EgressEnd): Promise<void>;
  /** The bound secrets the run's requests were refused `credential_unavailable` for, by name. */
  listUnavailableSecrets(tx: Transaction, runId: string): Promise<string[]>;
  /**
   * Every `pending` row → `failed: process_lost`; returns how many. The caller
   * holds the proxy lock and forwards nothing yet, so their holder is gone.
   */
  failLostEgress(tx: Transaction): Promise<number>;
  /**
   * Delete up to `limit` ended rows older than `olderThanDays` by the
   * database's clock, oldest first; returns how many. A `pending` row stays
   * whatever its age.
   */
  deleteExpiredEgress(
    tx: Transaction,
    args: { olderThanDays: number; limit: number },
  ): Promise<number>;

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
    subject: { class: "run" | "populate"; runId: string },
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

  async insertRegisterSession(
    tx: Transaction,
    session: { skillName: string; tipSha: string },
  ): Promise<string> {
    return single(
      await tx
        .insert(skillRegisterSessions)
        .values({ ...session, phase: "register_install", expiresAt: phaseEnd("register_install") })
        .returning({ id: skillRegisterSessions.id }),
    ).id;
  }

  async startRegisterCode(tx: Transaction, id: string): Promise<boolean> {
    const moved = await tx
      .update(skillRegisterSessions)
      .set({ phase: "register_code", expiresAt: phaseEnd("register_code") })
      .where(
        and(eq(skillRegisterSessions.id, id), eq(skillRegisterSessions.phase, "register_install")),
      )
      .returning({ id: skillRegisterSessions.id });
    return moved.length > 0;
  }

  async endRegisterSession(tx: Transaction, id: string): Promise<boolean> {
    const ended = await tx
      .update(skillRegisterSessions)
      .set({ phase: "done" })
      .where(and(eq(skillRegisterSessions.id, id), ne(skillRegisterSessions.phase, "done")))
      .returning({ id: skillRegisterSessions.id });
    return ended.length > 0;
  }

  async getEgressRegisterSession(
    tx: Transaction,
    subject: { phase: LiveRegisterPhase; registerSessionId: string },
  ): Promise<EgressRegisterSession> {
    const [row] = await tx
      .select({
        skillName: skillRegisterSessions.skillName,
        tipSha: skillRegisterSessions.tipSha,
        phase: skillRegisterSessions.phase,
        unexpired: sql<boolean>`${gt(skillRegisterSessions.expiresAt, sql`now()`)}`,
      })
      .from(skillRegisterSessions)
      .where(eq(skillRegisterSessions.id, subject.registerSessionId));
    if (row === undefined) return { kind: "missing" };
    if (row.phase !== subject.phase || !row.unexpired) return { kind: "not_admitted" };
    return { kind: "admitted", skillName: row.skillName, tipSha: row.tipSha };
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

  async listUnavailableSecrets(tx: Transaction, runId: string): Promise<string[]> {
    const rows = await tx
      .selectDistinct({ bindings: skillEgress.bindings })
      .from(skillEgress)
      .where(
        and(eq(skillEgress.runId, runId), eq(skillEgress.failureReason, "credential_unavailable")),
      );
    const names = rows
      .flatMap(({ bindings }) => bindings ?? [])
      .filter(({ use }) => use === "unavailable")
      .map(({ name }) => name);
    return R.unique(names).toSorted();
  }

  async failLostEgress(tx: Transaction): Promise<number> {
    const lost = await tx
      .update(skillEgress)
      .set({ outcome: "failed", failureReason: "process_lost" })
      .where(PENDING_EGRESS)
      .returning({ id: skillEgress.id });
    return lost.length;
  }

  async deleteExpiredEgress(
    tx: Transaction,
    { olderThanDays, limit }: { olderThanDays: number; limit: number },
  ): Promise<number> {
    // Ids are UUIDv7, so the primary key yields the oldest rows first.
    const expired = tx
      .select({ id: skillEgress.id })
      .from(skillEgress)
      .where(
        and(
          lt(skillEgress.createdAt, sql`now() - make_interval(days => ${olderThanDays})`),
          ne(skillEgress.outcome, "pending"),
        ),
      )
      .orderBy(asc(skillEgress.id))
      .limit(limit);
    const deleted = await tx
      .delete(skillEgress)
      .where(inArray(skillEgress.id, expired))
      .returning({ id: skillEgress.id });
    return deleted.length;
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
