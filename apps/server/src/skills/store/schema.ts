import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { conversations, messages, profiles, users } from "../../agent/store/schema.js";
import { jsonbZod, pk, ts } from "../../db/helpers.js";
import { userIdentities } from "../../transport/store/schema.js";
import { SkillSpecSchema } from "../draft/spec.js";
import { SkillDraftStateSchema } from "../draft/state.js";
import { EgressBindingsSchema } from "../egress/secret-placement.js";
import {
  ClassifierLogSchema,
  SkillEffectsSchema,
  SkillInputsSchema,
  SkillInvocationInputsSchema,
  SkillInvocationOutputSchema,
  SkillIoSchema,
  SkillRunResourceUsageSchema,
  SkillSchemasSchema,
} from "../types.js";

// --- Enums ---

export const skillTier = pgEnum("skill_tier", ["wasm", "container"]);

export const skillRiskTier = pgEnum("skill_risk_tier", ["auto", "notify", "approve"]);

export const skillRunStatus = pgEnum("skill_run_status", ["running", "success", "error"]);

export const skillRunTrigger = pgEnum("skill_run_trigger", ["manual", "cron", "event"]);

/**
 * Stripe-pattern recovery point for `skill_runs`. Drives the
 * idempotency-key replay path inside `runner.invoke`:
 *
 *   - `started` — row inserted; no runtime has sent the task. A retry that
 *     sees this state refuses re-execution: the original may have
 *     crashed OR another worker may be preparing this same key.
 *   - `dispatched` — a runtime moved the row here immediately before
 *     sending `task_invoke`, writing `deadline_at`. The body may be
 *     running or may have acted; a retry refuses it as for `started`.
 *   - `executed` — execute completed and its result is committed
 *     (output/error/error_kind/rusage/finished_at). Output validation +
 *     final `status` write may not have happened yet. A retry replays only
 *     the cheap finalize step against the cached execute payload.
 *   - `finished` — `status` set, audit row terminal. A retry returns the
 *     cached result without touching the runtime.
 *
 * `skill-runs-sweeper` finishes a row stuck at `started` or `dispatched`
 * (design/skills-runs.md → Run failures → Stuck runs). The columns each point
 * sets are pinned by the `chk_skill_runs_*` CHECKs on the table
 * (design/skills-runs.md → At-most-once invocation, per-state data). Pattern
 * derives from brandur.org/idempotency-keys (atomic phases + recovery
 * points).
 */
export const skillRunRecoveryPoint = pgEnum("skill_run_recovery_point", [
  "started",
  "dispatched",
  "executed",
  "finished",
]);

/**
 * Why a run failed, set iff `error` is (design/skills-runs.md → Run failures).
 * Each kind has one class (`skillRunErrorClass`); `unknown` is written only
 * by the migration, on error rows from before the column, and `fire_skipped`
 * only by a cron fire's skip, as the tombstone that fences its key.
 */
export const skillRunErrorKind = pgEnum("skill_run_error_kind", [
  "skill_raised",
  "output_invalid",
  "load_failed",
  "wall_clock_exceeded",
  "memory_exceeded",
  "skill_failed",
  "input_invalid",
  "skill_retryable",
  "runtime_unavailable",
  "dependency_unavailable",
  "egress_unavailable",
  "credential_unavailable",
  "host_lost",
  "result_lost",
  "unknown",
  "fire_skipped",
]);

/**
 * Why a cron fire skipped (design/skills-runs.md → Cron fires), recorded on its
 * skip tombstone. `handler_failed`: the fire's dispatch failed after its
 * retries; `cancelled`: the fire was cancelled.
 */
export const skillCronSkipReason = pgEnum("skill_cron_skip_reason", [
  "skill_not_found",
  "not_scheduled",
  "skill_disabled",
  "invalid_inputs",
  "sandbox_unavailable",
  "wasm_packages_unavailable",
  "handler_failed",
  "cancelled",
]);

/**
 * `pending_approval` is the one non-terminal state; `live`, `denied` and
 * `rolled_back` are terminal. Approval puts the deploy `live` in the same
 * transaction, so there is no state between them.
 */
export const skillDeployStatus = pgEnum("skill_deploy_status", [
  "pending_approval",
  "denied",
  "live",
  "rolled_back",
]);

/**
 * Predicate of `idx_skill_runs_running`, spelled as a literal: the sweeper's
 * listing repeats it, and a bound parameter could not prove it under a
 * generic prepared plan.
 */
export const RUNNING_RUN = sql`status = 'running'`;

// --- Tables ---

/**
 * The DB-side projection of `main` in the skills git repo. Authoritative
 * source is the bare repo at `$COGMO_SKILLS_PATH`; rows are written by the
 * register RPC inside the same transaction that advances `main`. `git_sha` is
 * the commit pin — invocation always reads `SKILL.md` and `skill.py` from this
 * sha, not from a working tree.
 */
export const skills = pgTable(
  "skills",
  {
    id: pk(),
    name: text("name").notNull().unique(),
    tier: skillTier("tier").notNull(),
    riskTier: skillRiskTier("risk_tier").notNull(),
    effects: jsonbZod("effects", SkillEffectsSchema).notNull(),
    schedule: text("schedule"), // cron expression; null = not scheduled
    /**
     * Next scheduled fire time in UTC. Populated by register/approve/rollback
     * via `computeNextRun(schedule, env.USER_TIMEZONE, now())` whenever
     * `schedule` is non-null; otherwise null. The ticker (`skill-cron-ticker`)
     * locks rows whose `next_run_at <= now()` and advances the column in the
     * same transaction. The `(schedule IS NULL) = (next_run_at IS NULL)`
     * invariant is enforced by `chk_skills_next_run_at_iff_schedule` below.
     */
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    /**
     * Who a cron fire runs as. Set iff the schedule is live — `schedule` set
     * on an enabled row (`chk_skills_run_as_iff_live_schedule`); see
     * design/skills.md → Run-as identity.
     */
    runAsUserId: uuid("run_as_user_id").references(() => users.id),
    runAsProfileId: uuid("run_as_profile_id").references(() => profiles.id),
    /** Last fire timestamp. Null = never fired. */
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    gitSha: text("git_sha").notNull(),
    /**
     * sha256 of `requirements.lock` at `git_sha`. Null when the skill's
     * manifest declares no dependencies. Drives the per-lockfile-hash venv
     * cache key and the reachability sweep: a `<hash>/` cache dir is GC-able
     * iff no enabled-or-disabled skill row carries it. Updated atomically
     * with `git_sha` in the same register/approve/rollback transaction.
     * See `design/skills-runtime.md` → Dependencies.
     */
    lockfileHash: text("lockfile_hash"),
    inputs: jsonbZod("inputs", SkillInputsSchema).notNull(),
    outputs: jsonbZod("outputs", SkillIoSchema), // null for side-effect-only skills
    disabled: boolean("disabled").notNull().default(false),
    createdAt: ts(),
  },
  (t) => [
    // Partial index over scheduled, enabled rows — the ticker's hot path. A
    // composite (disabled, next_run_at) index over the full table would scan
    // unscheduled rows on every tick; partial keeps the b-tree to just the
    // O(scheduled) rows that can actually fire.
    index("idx_skills_due").on(t.nextRunAt).where(sql`schedule IS NOT NULL AND disabled = false`),
    check(
      "chk_skills_next_run_at_iff_schedule",
      sql`(${t.schedule} IS NULL) = (${t.nextRunAt} IS NULL)`,
    ),
    check(
      "chk_skills_run_as_iff_live_schedule",
      sql`(${t.schedule} IS NOT NULL AND NOT ${t.disabled}) = (${t.runAsUserId} IS NOT NULL) AND (${t.schedule} IS NOT NULL AND NOT ${t.disabled}) = (${t.runAsProfileId} IS NOT NULL)`,
    ),
  ],
);

/**
 * Append-only deploy history. One row per `register` attempt that produces a
 * classified result. `prior_git_sha` is the live version the deploy replaces
 * (a version with a `live` or `rolled_back` row), null when none was live;
 * the deploy notification shows it. The per-state columns follow
 * `status` (design/skills-deploy.md → Deploy lifecycle, per-state data):
 * `resolved_at` is set iff the row is terminal
 * (`chk_skill_deploys_resolved_at_iff_terminal`), and `approved_by` — the
 * identity that approved an `approve`-tier deploy — is set only on a `live`
 * row (`chk_skill_deploys_approved_by_only_live`); it stays null on a row
 * that went live without a human in the loop.
 */
export const skillDeploys = pgTable(
  "skill_deploys",
  {
    id: pk(),
    skillId: uuid("skill_id")
      .notNull()
      .references(() => skills.id),
    gitSha: text("git_sha").notNull(),
    priorGitSha: text("prior_git_sha"),
    riskTier: skillRiskTier("risk_tier").notNull(),
    status: skillDeployStatus("status").notNull(),
    approvedBy: uuid("approved_by").references(() => userIdentities.id),
    classifierLog: jsonbZod("classifier_log", ClassifierLogSchema).notNull(),
    /**
     * The schemas register checked for this deploy, which approve and
     * rollback put live. Null only on rows from before the column, whose
     * sha's frontmatter carries them.
     */
    schemas: jsonbZod("schemas", SkillSchemasSchema),
    /**
     * A rollback's target: the commit whose skill files the row's restoring
     * commit put back, never itself a restoring commit. Set iff the row is
     * `rolled_back`.
     */
    restoresGitSha: text("restores_git_sha"),
    /**
     * The commit whose files the deploy was judged on: the row's own
     * `git_sha`, as every writer sets it. Null only on rows written by a
     * release without the column.
     */
    reviewedGitSha: text("reviewed_git_sha"),
    createdAt: ts(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_skill_deploys_skill_id").on(t.skillId),
    check(
      "chk_skill_deploys_restores_iff_rolled_back",
      sql`(${t.status} = 'rolled_back') = (${t.restoresGitSha} IS NOT NULL)`,
    ),
    check(
      "chk_skill_deploys_resolved_at_iff_terminal",
      sql`(${t.status} = 'pending_approval') = (${t.resolvedAt} IS NULL)`,
    ),
    check(
      "chk_skill_deploys_approved_by_only_live",
      sql`${t.approvedBy} IS NULL OR ${t.status} = 'live'`,
    ),
  ],
);

/** How the skills remote's `main` stands to local `main` (design/skills.md → Repo location → Mirror state). */
export const skillsMirrorStatus = pgEnum("skills_mirror_status", ["synced", "behind", "diverged"]);

/** Why the last push of `main` to the skills remote failed. */
export const skillsMirrorFailure = pgEnum("skills_mirror_failure", [
  "rejected",
  "unreachable",
  "auth",
  "timeout",
]);

/**
 * The skills remote's mirror state, a singleton: every transaction that
 * advances `main` writes `local_sha`, every push records its result, and the
 * `skills-mirror-reconcile` cron pushes while it is `behind`.
 */
export const skillsRepoMirror = pgTable(
  "skills_repo_mirror",
  {
    id: pk(),
    singleton: boolean("singleton").notNull().unique(),
    status: skillsMirrorStatus("status").notNull(),
    /** `main` as last marked; null before `main` is born. */
    localSha: text("local_sha"),
    /** The sha the last recorded push landed, or the reconcile saw on the remote; null before one is recorded. */
    pushedSha: text("pushed_sha"),
    /** The last failed push's cause; null once one lands. */
    lastFailure: skillsMirrorFailure("last_failure"),
    createdAt: ts(),
  },
  (t) => [
    check("chk_skills_repo_mirror_singleton", sql`${t.singleton}`),
    check(
      "chk_skills_repo_mirror_synced_no_failure",
      sql`${t.status} <> 'synced' OR ${t.lastFailure} IS NULL`,
    ),
    check(
      "chk_skills_repo_mirror_diverged_rejected",
      sql`${t.status} <> 'diverged' OR ${t.lastFailure} = 'rejected'`,
    ),
  ],
);

/**
 * The commit that moved every skill to `skills/<name>/`, written once by
 * `migrateSkillsLayout`. A sha it is an ancestor of (or equal to) keeps a
 * skill's files in `skills/<name>/`; any other keeps them at the repo root
 * (design/skills.md → Per-skill structure).
 */
export const skillsRepoLayout = pgTable(
  "skills_repo_layout",
  {
    id: pk(),
    singleton: boolean("singleton").notNull().unique(),
    layoutCommitSha: text("layout_commit_sha").notNull(),
    createdAt: ts(),
  },
  (t) => [check("chk_skills_repo_layout_singleton", sql`${t.singleton}`)],
);

/**
 * Append-only invocation log. `inputs` / `output` are validated at invoke time
 * against the per-skill JSON Schema in the manifest (ajv); the store layer
 * round-trips them as opaque JSON.
 *
 * The lifecycle is `recovery_point` (the phase) with `status` (the verdict);
 * the `chk_skill_runs_*` CHECKs pin which columns each phase has set
 * (design/skills-runs.md → At-most-once invocation → Per-state data).
 */
export const skillRuns = pgTable(
  "skill_runs",
  {
    id: pk(),
    skillId: uuid("skill_id")
      .notNull()
      .references(() => skills.id),
    trigger: skillRunTrigger("trigger").notNull(),
    inputs: jsonbZod("inputs", SkillInvocationInputsSchema).notNull(), // pass-through
    status: skillRunStatus("status").notNull(),
    // Null on error, but for an `output_invalid` one, which keeps what the
    // skill returned (`chk_skill_runs_outcome`).
    output: jsonbZod("output", SkillInvocationOutputSchema),
    error: text("error"),
    /** Set iff `error` is (`chk_skill_runs_error_kind_with_error`). */
    errorKind: skillRunErrorKind("error_kind"),
    /**
     * Why the cron fire skipped; set iff `error_kind` is `fire_skipped`
     * (`chk_skill_runs_skip_reason`), whose `error` keeps the detail.
     */
    skipReason: skillCronSkipReason("skip_reason"),
    /**
     * Per-run wall-clock + peak-memory metrics. Null before
     * `recovery_point='executed'`; written with the executed payload, or by
     * the sweeper. Shape defined by {@link SkillRunResourceUsageSchema} in
     * `../types.ts`.
     */
    resourceUsage: jsonbZod("resource_usage", SkillRunResourceUsageSchema),
    /**
     * Caller-supplied deterministic-per-fire token. Set when the run is
     * driven by a context that may retry (cron-fire dispatcher, agent-loop
     * tool call); null when the invocation is one-shot (CLI, ad-hoc
     * tests). The unique constraint below makes `runner.invoke` safe
     * against duplicate fires for the same logical trigger.
     */
    idempotencyKey: text("idempotency_key"),
    /**
     * Stripe-pattern phase marker. See `skillRunRecoveryPoint` enum
     * docstring. Defaults to `started` on insert.
     */
    recoveryPoint: skillRunRecoveryPoint("recovery_point").notNull().default("started"),
    /**
     * When the sweeper may take a dispatched run as lost: the dispatch time
     * plus the wall clock and a grace for the kill and the result frame.
     * Written by the dispatch, so null at `started`; null past it only on a
     * row never dispatched (`chk_skill_runs_deadline_at`).
     */
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    /**
     * The audit of who ran what: the skill's sha the run executed and its
     * run-as user and profile, set together (`chk_skill_runs_audit_together`)
     * on every new row. Null only on rows from before the columns and on a
     * cron fire's skip tombstone, which runs nothing as no one.
     */
    gitSha: text("git_sha"),
    runAsUserId: uuid("run_as_user_id").references(() => users.id),
    runAsProfileId: uuid("run_as_profile_id").references(() => profiles.id),
    /** Whether the run is a shadow fire (design/skills-authoring.md → Risk tiers without a human). Written by every insert. */
    shadow: boolean("shadow").notNull(),
    // `architecture-rules.md` mandates `created_at` on every table; for an
    // append-only run log the row's creation time IS the start-of-execution
    // time.
    createdAt: ts(),
    /** When the worker returned, or the sweeper finished the run; null before `executed`. */
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_skill_runs_skill_id").on(t.skillId),
    // The sweeper's scan: only runs in flight, a handful against an
    // append-only log.
    index("idx_skill_runs_running").on(t.createdAt).where(RUNNING_RUN),
    // `deleteProfile` counts the runs that ran as a profile.
    index("idx_skill_runs_run_as_profile_id").on(t.runAsProfileId),
    // Plain UNIQUE constraint — Postgres treats NULLs as not-equal under
    // default unique semantics, so multiple null-key rows (CLI / tests)
    // coexist freely while non-null keys are constrained to one row.
    unique("uniq_skill_runs_idempotency_key").on(t.idempotencyKey),
    // A terminal verdict exists exactly in the `finished` phase.
    check(
      "chk_skill_runs_status_iff_finished",
      sql`(${t.recoveryPoint} = 'finished') = (${t.status} <> 'running')`,
    ),
    // The executed payload (`finished_at`, `resource_usage`, and whichever of
    // `output` / `error` the worker produced) arrives with the `executed`
    // phase and is absent before it.
    check(
      "chk_skill_runs_executed_payload",
      sql`(${t.recoveryPoint} IN ('executed', 'finished')) = (${t.finishedAt} IS NOT NULL) AND (${t.recoveryPoint} IN ('executed', 'finished')) = (${t.resourceUsage} IS NOT NULL) AND (${t.recoveryPoint} IN ('executed', 'finished') OR (${t.output} IS NULL AND ${t.error} IS NULL))`,
    ),
    // `output` and `error` are alternatives, but for an `output_invalid`
    // verdict, which keeps what the skill returned; an `error` verdict names
    // its reason, a `success` verdict has no error.
    check(
      "chk_skill_runs_outcome",
      sql`(${t.output} IS NULL OR ${t.error} IS NULL OR (${t.status} = 'error' AND ${t.errorKind} = 'output_invalid')) AND (${t.status} <> 'success' OR ${t.error} IS NULL) AND (${t.status} <> 'error' OR ${t.error} IS NOT NULL)`,
    ),
    check(
      "chk_skill_runs_error_kind_with_error",
      sql`(${t.errorKind} IS NULL) = (${t.error} IS NULL)`,
    ),
    // A cron fire's skip tombstone, and nothing else, names its reason. `IS
    // TRUE`: a null `error_kind` is not a skip.
    check(
      "chk_skill_runs_skip_reason",
      sql`((${t.errorKind} = 'fire_skipped') IS TRUE) = (${t.skipReason} IS NOT NULL)`,
    ),
    // `deadline_at` arrives with the dispatch and stays.
    check(
      "chk_skill_runs_deadline_at",
      sql`(${t.recoveryPoint} <> 'started' OR ${t.deadlineAt} IS NULL) AND (${t.recoveryPoint} IN ('started', 'executed', 'finished') OR ${t.deadlineAt} IS NOT NULL)`,
    ),
    check(
      "chk_skill_runs_audit_together",
      sql`(${t.gitSha} IS NULL) = (${t.runAsUserId} IS NULL) AND (${t.gitSha} IS NULL) = (${t.runAsProfileId} IS NULL)`,
    ),
  ],
);

/**
 * Per-`ctx.*` RPC audit log scoped to a `skill_runs` row. `target` carries the
 * method's *target name* (secret name, memory bank, model id) — never the
 * value. Frame-layer logging in the worker never writes ctx_result payloads;
 * this row is the only persisted trace of what a skill touched.
 */
export const skillContextCalls = pgTable(
  "skill_context_calls",
  {
    id: pk(),
    runId: uuid("run_id")
      .notNull()
      .references(() => skillRuns.id),
    method: text("method").notNull(), // 'secrets.get' | 'memory.recall' | ...
    target: text("target"), // null when the method takes no target (e.g. `now()`)
    ok: boolean("ok").notNull(),
    error: text("error"),
    // `architecture-rules.md` mandates `created_at`; for this audit log the
    // creation time IS the call time.
    createdAt: ts(),
  },
  (t) => [index("idx_skill_context_calls_run_id").on(t.runId)],
);

/** Which verify credential of a register the egress proxy admits. */
export const skillRegisterPhase = pgEnum("skill_register_phase", [
  "register_install",
  "register_code",
  "done",
]);

/**
 * One register's, dry run's or approve's checks behind the egress proxy
 * (design/skills-egress.md → Egress proxy → Register phases): what its
 * sessions' credentials name.
 */
export const skillRegisterSessions = pgTable("skill_register_sessions", {
  id: pk(),
  skillName: text("skill_name").notNull(),
  /** The commit whose manifest `verify_code` reads its hosts from. */
  tipSha: text("tip_sha").notNull(),
  phase: skillRegisterPhase("phase").notNull(),
  /** Nothing is admitted past it. Each phase sets its own. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: ts(),
});

/** What became of a request through the egress proxy (design/skills-egress.md → Egress proxy → Audit). */
export const skillEgressOutcome = pgEnum("skill_egress_outcome", [
  "pending",
  "forwarded",
  "shadowed",
  "denied",
  "failed",
]);

/** The classes of egress credential a request can carry. */
export const skillEgressClass = pgEnum("skill_egress_class", [
  "run",
  "populate",
  "verify_install",
  "verify_code",
]);

export const skillEgressFailureReason = pgEnum("skill_egress_failure_reason", [
  "host_not_allowed",
  "blocked_address",
  "credential_revoked",
  "credential_unavailable",
  "not_http",
  "too_large",
  "over_limit",
  "timeout",
  "upstream_error",
  "client_aborted",
  "process_lost",
]);

/** Predicate of `idx_skill_egress_pending`, a literal the sweep repeats. */
export const PENDING_EGRESS = sql`outcome = 'pending'`;

/**
 * One row per request through the egress proxy, a run's or a register's. A forwarded
 * request's row commits `pending` before the request leaves, and completes
 * once; any other is inserted at its outcome. It holds no query string,
 * header or body.
 */
export const skillEgress = pgTable(
  "skill_egress",
  {
    id: pk(),
    /** Null for a register's request. */
    runId: uuid("run_id").references(() => skillRuns.id),
    /** Null for a run's request. */
    registerSessionId: uuid("register_session_id").references(() => skillRegisterSessions.id),
    credentialClass: skillEgressClass("credential_class").notNull(),
    method: text("method").notNull(),
    /** Empty when the request named no `http` or `https` URL, as `path` is. */
    origin: text("origin").notNull(),
    /**
     * A raw secret issued to the run reads `{{raw}}`; empty for a run of
     * another process, whose secrets the proxy's cannot tell.
     */
    path: text("path").notNull(),
    /** The request body's. */
    requestBytes: integer("request_bytes").notNull(),
    /** Null while pending, and for a request whose end nobody saw. */
    responseBytes: integer("response_bytes"),
    /** The upstream's, or the shadow reply's; null when no response began. */
    status: integer("status"),
    outcome: skillEgressOutcome("outcome").notNull(),
    failureReason: skillEgressFailureReason("failure_reason"),
    /** What became of the bound secrets the request named; null when it named none. */
    bindings: jsonbZod("bindings", EgressBindingsSchema),
    createdAt: ts(),
  },
  (t) => [
    index("idx_skill_egress_run_id").on(t.runId),
    index("idx_skill_egress_register_session_id").on(t.registerSessionId),
    index("idx_skill_egress_pending").on(t.id).where(PENDING_EGRESS),
    check("chk_skill_egress_subject", sql`num_nonnulls(${t.runId}, ${t.registerSessionId}) = 1`),
    check(
      "chk_skill_egress_class_subject",
      sql`(${t.credentialClass} IN ('run', 'populate')) = (${t.runId} IS NOT NULL)`,
    ),
    check(
      "chk_skill_egress_failure_reason",
      sql`(${t.outcome} IN ('denied', 'failed')) = (${t.failureReason} IS NOT NULL)`,
    ),
    check(
      "chk_skill_egress_response",
      sql`(${t.outcome} <> 'pending' OR (${t.status} IS NULL AND ${t.responseBytes} IS NULL)) AND (${t.outcome} NOT IN ('forwarded', 'shadowed') OR (${t.status} IS NOT NULL AND ${t.responseBytes} IS NOT NULL))`,
    ),
  ],
);

export const egressCaStatus = pgEnum("egress_ca_status", ["active", "retiring", "retired"]);

/**
 * The generations of the CA the egress proxy signs with (design/skills-egress.md →
 * Egress proxy → CA rotation). Each one's key and certificate are in the
 * secrets row `secret_name` names.
 */
export const egressCaGenerations = pgTable(
  "egress_ca_generations",
  {
    id: pk(),
    generation: integer("generation").notNull().unique(),
    status: egressCaStatus("status").notNull(),
    secretName: text("secret_name").notNull().unique(),
    createdAt: ts(),
  },
  (t) => [
    uniqueIndex("uq_egress_ca_generations_active").on(t.status).where(sql`status = 'active'`),
    uniqueIndex("uq_egress_ca_generations_retiring").on(t.status).where(sql`status = 'retiring'`),
  ],
);

// --- Skill drafts (design/skill-drafts.md) ---

export const skillDraftStatus = pgEnum("skill_draft_status", [
  "specifying",
  "authoring",
  "registering",
  "awaiting_approval",
  "blocked",
  "live",
  "abandoned",
]);

export const skillDraftBlockedReason = pgEnum("skill_draft_blocked_reason", [
  "checks_refused",
  "task_failed",
  "task_cancelled",
  "main_moved",
  "denied",
  "repo_unconfigured",
  "sandbox_unavailable",
  "commit_unavailable",
  "register_unavailable",
  "skill_exists",
  "internal",
]);

/** Predicate of `uq_skill_drafts_open_name`, which the keyed insert names as its `targetWhere`. */
export const OPEN_SKILL_DRAFT = sql`status NOT IN ('live', 'abandoned')`;

/**
 * One request for one new skill, from its spec card to its end
 * (design/skill-drafts.md → The unit). A draft's coding tasks are the
 * `coding_tasks` rows with its id in `trigger_ref`.
 */
export const skillDrafts = pgTable(
  "skill_drafts",
  {
    id: pk(),
    skillName: text("skill_name").notNull(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id),
    /** With `platform_address`, the chat it was asked for in. A `channels.type` with no FK, since setup replaces the row. */
    channelType: text("channel_type").notNull(),
    platformAddress: text("platform_address").notNull(),
    status: skillDraftStatus("status").notNull(),
    /** Coding tasks started. */
    attempt: integer("attempt").notNull(),
    /** Grows on every entry to a parked state, so a card of an earlier park matches no row. */
    parkSeq: integer("park_seq").notNull(),
    spec: jsonbZod("spec", SkillSpecSchema).notNull(),
    state: jsonbZod("state", SkillDraftStateSchema).notNull(),
    /** Null unless `status` is `blocked`. */
    blockedReason: skillDraftBlockedReason("blocked_reason"),
    /** The `draft_skill` call that wrote `spec`. */
    idempotencyKey: text("idempotency_key").notNull().unique("uq_skill_drafts_idempotency_key"),
    transitionedAt: timestamp("transitioned_at", { withTimezone: true }).notNull(),
    createdAt: ts(),
  },
  (t) => [
    uniqueIndex("uq_skill_drafts_open_name").on(t.skillName).where(OPEN_SKILL_DRAFT),
    // `IS NOT DISTINCT FROM`, since a bare `=` is NULL on a missing key, which a CHECK accepts.
    check(
      "chk_skill_drafts_state_status",
      sql`${t.state}->>'status' IS NOT DISTINCT FROM ${t.status}::text`,
    ),
    check(
      "chk_skill_drafts_blocked_reason",
      sql`(${t.status} = 'blocked') = (${t.blockedReason} IS NOT NULL)`,
    ),
  ],
);

// --- skill_run_messages ---

/** Where a scheduled run's message is (design/skills-runs.md → Scheduled results). */
export const skillRunMessageStatus = pgEnum("skill_run_message_status", [
  "sending",
  "sent",
  "failed",
  "skipped",
]);

export const skillRunMessageReason = pgEnum("skill_run_message_reason", [
  // `skipped`: never placed in a conversation.
  "no_reachable_channel",
  "not_placed",
  // `failed`: placed, and the user may not have it.
  "no_open_chat",
  "post_failed",
  "outcome_lost",
]);

/**
 * The message a scheduled run's result is sent as, one per run
 * (`transport/deliver-skill-result.ts`). `text` is what was sent: masked and cut.
 */
export const skillRunMessages = pgTable(
  "skill_run_messages",
  {
    id: pk(),
    runId: uuid("run_id")
      .notNull()
      .references(() => skillRuns.id),
    status: skillRunMessageStatus("status").notNull(),
    /** Set iff `failed` or `skipped` (`chk_skill_run_messages_reason`). */
    reason: skillRunMessageReason("reason"),
    /** Null iff `skipped`, as `text` is (`chk_skill_run_messages_placed`). */
    conversationId: uuid("conversation_id").references(() => conversations.id),
    text: text("text"),
    /** The user row whose turn context told the agent of it; null until one has. */
    shownMessageId: uuid("shown_message_id").references(() => messages.id),
    createdAt: ts(),
  },
  (t) => [
    unique("uniq_skill_run_messages_run_id").on(t.runId),
    index("idx_skill_run_messages_conversation_id").on(t.conversationId),
    check(
      "chk_skill_run_messages_reason",
      sql`CASE ${t.status} WHEN 'skipped' THEN (${t.reason} IN ('no_reachable_channel', 'not_placed')) IS TRUE WHEN 'failed' THEN (${t.reason} IN ('no_open_chat', 'post_failed', 'outcome_lost')) IS TRUE ELSE ${t.reason} IS NULL END`,
    ),
    check(
      "chk_skill_run_messages_placed",
      sql`(${t.status} = 'skipped') = (${t.conversationId} IS NULL) AND (${t.status} = 'skipped') = (${t.text} IS NULL)`,
    ),
    check(
      "chk_skill_run_messages_shown",
      sql`${t.shownMessageId} IS NULL OR ${t.status} IN ('sent', 'failed')`,
    ),
  ],
);
