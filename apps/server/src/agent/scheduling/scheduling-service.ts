/**
 * Scheduling namespace on the per-turn `Service`. Surfaces the
 * `schedule_task` / `list_tasks` / `remove_task` agent tools, the
 * wizard's recurring-tasks step, and the `/schedules` channel command
 * (when implemented).
 *
 * Per-conversation scope: every method operates on the user + profile
 * the orchestrator scopes the service to. Tools never pass userId or
 * profileId — those are baked in at factory time, mirroring the rest
 * of the Service ACL pattern.
 *
 * Validation, cap enforcement, and timezone defaulting live here so
 * every caller (tools, wizard, /schedules) gets identical semantics
 * without having to re-do the work.
 *
 * Error envelope: `Result<T, SchedulingError>`. The `kind` discriminator
 * carries enough detail for the LLM to self-correct from a `tool_result`
 * (e.g. `validation/malformed`, `validation/interval_too_short` —
 * openclaw#9283 showed unstructured cron errors cause infinite
 * retry loops).
 */

import { err, ok, type Result } from "neverthrow";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { MemoryOrigin } from "../memory-tags.js";
import {
  type AgentStore,
  type Lateness,
  LatenessSchema,
  MAX_GRACE_SECONDS,
  MIN_GRACE_SECONDS,
  type Profile,
  type ScheduledTask,
  type ScheduledTaskStore,
  type ScheduleKind,
} from "../store/index.js";
import { type CronValidationError, computeNextRun, isValidTimezone, validateCron } from "./cron.js";

const log = logger.child({ component: "scheduling.service" });

/** Default per-user active-task cap. Higher than ChatGPT Tasks's 10 — single-user scale. */
export const DEFAULT_SCHEDULED_TASK_CAP = 200;

/**
 * Maximum prompt length persisted to `scheduled_tasks.prompt`. Every
 * fire replays the prompt verbatim as a user-role message, so a
 * multi-KB prompt would balloon every invocation. 4000 chars is
 * generous for natural-language instructions while bounded enough that
 * a runaway prompt can't dominate the agent's input budget.
 */
export const MAX_PROMPT_LENGTH = 4000;

/**
 * Structured failure modes from the scheduling service. Each kind
 * carries the specific detail the LLM needs to fix its input. Mirrors
 * the `CronValidationError` shape from `cron.ts` for the validation
 * variants.
 */
export type SchedulingError =
  | { kind: "validation"; cause: CronValidationError }
  | { kind: "invalid_run_at"; runAt: string; message: string }
  | { kind: "prompt_too_long"; length: number; maxLength: number }
  | { kind: "invalid_grace"; seconds: number; minSeconds: number; maxSeconds: number }
  | { kind: "task_cap_exceeded"; limit: number; current: number }
  | { kind: "not_found"; id: string };

/** Input for `service.scheduling.create` — discriminated by recurrence kind. */
export type CreateScheduleArgs =
  | {
      kind: "recurring";
      cron: string;
      /** IANA timezone, e.g. "Europe/London". Defaults to the service's `defaultTimezone`. */
      timezone?: string;
      prompt: string;
      /** How late a fire may still run. Defaults to `next_occurrence`. */
      lateness?: Lateness;
    }
  | {
      kind: "one_off";
      /** ISO 8601 timestamp, e.g. "2026-06-01T15:00:00Z" or with offset "...+01:00". */
      runAt: string;
      /** Tz for audit display only — one-offs don't recur, so DST is irrelevant. Defaults to `defaultTimezone`. */
      timezone?: string;
      prompt: string;
      /** How late the fire may still run, `grace` counted from `runAt`. Defaults to `none`. */
      lateness?: OneOffLateness;
    };

/** A one-off has no next occurrence, so no `next_occurrence` deadline. */
export type OneOffLateness = Exclude<Lateness, { kind: "next_occurrence" }>;

/** LLM-facing summary of a scheduled task, returned by `list`. */
export interface ScheduledTaskSummary {
  id: string;
  kind: ScheduleKind;
  cron: string | null;
  prompt: string;
  timezone: string;
  nextRunAt: Date;
  lastRunAt: Date | null;
  enabled: boolean;
}

export interface SchedulingService {
  /**
   * Create a scheduled task. Validates the cron (for recurring) or
   * `runAt` (for one-off), enforces the per-user cap, computes
   * `nextRunAt`, and persists. Returns `{ id, nextRunAt }` on success.
   */
  create(
    args: CreateScheduleArgs,
    /**
     * Deterministic-per-request token from the tool call's
     * `ToolCallContext`. A duplicate schedule is worse than most duplicate
     * side effects — it fires on every tick, forever — so the tool path
     * always supplies one. Omitted by callers with no retry semantics.
     */
    idempotencyKey?: string,
  ): Promise<Result<{ id: string; nextRunAt: Date }, SchedulingError>>;

  /**
   * List the scoped user's scheduled tasks, newest-first, disabled rows
   * included. Another profile's are left out when that profile is private, and
   * any made under a restricted class the turn isn't cleared for.
   */
  list(): Promise<ReadonlyArray<ScheduledTaskSummary>>;

  /**
   * Delete a scheduled task. Verifies the row belongs to the scoped
   * user before deleting (defence against tools that supply a spoofed
   * id from another user). Returns `not_found` if the id doesn't
   * exist, isn't owned by this user, or isn't one `list` shows.
   */
  remove(id: string): Promise<Result<void, SchedulingError>>;
}

export interface SchedulingServiceDeps {
  runInTx: Transactor;
  agentStore: ScheduledTaskStore & Pick<AgentStore, "getProfile" | "listProfiles">;
  userId: string;
  profileId: string;
  /** Whether the profile was private when the caller read it: only then does it see a private profile's tasks. */
  profilePrivate: boolean;
  /** Whose words a task made now holds: the turn's. */
  spokenOrigin: (tx: Transaction) => Promise<MemoryOrigin>;
  /** Whether words of an origin may be shown to the turn. */
  mayBeShown: (origin: MemoryOrigin) => boolean;
  /** Fallback IANA tz when create() args omit `timezone`. Sourced from `env.USER_TIMEZONE`. */
  defaultTimezone: string;
  /** Maximum active (enabled or disabled) tasks per user. Defaults to `DEFAULT_SCHEDULED_TASK_CAP`. */
  taskCap?: number;
}

export function createSchedulingService(deps: SchedulingServiceDeps): SchedulingService {
  const taskCap = deps.taskCap ?? DEFAULT_SCHEDULED_TASK_CAP;

  /**
   * Every other read in this service is user-scoped; the idempotency-key
   * lookups are not, because the key is unique on its own. The key embeds a
   * conversation-scoped inbound id, so a cross-user hit would mean the key
   * space itself is broken — but resting the invariant on how callers happen
   * to build keys is how it stops holding later.
   */
  const assertOwnedByCaller = (row: ScheduledTask, key: string): void => {
    if (row.userId !== deps.userId) {
      throw new Error(
        `idempotency key ${key} resolves to another user's schedule — key space collision`,
      );
    }
  };

  /**
   * Whether the scoped profile may see a profile's tasks: one's that isn't
   * private, or its own. A call that read its profile before the mark sees
   * none made after it, since its conversation may have moved to another.
   */
  const visible = (owner: Pick<Profile, "id" | "private">): boolean =>
    !owner.private || (deps.profilePrivate && owner.id === deps.profileId);

  return {
    async create(args, idempotencyKey) {
      // Ahead of validation, not just ahead of the cap. A one-off retried
      // after its own `runAt` fails `parseRunAt` ("must be in the future")
      // and would never reach the recovery below — the crash retry the key
      // exists for is exactly the one that arrives late. The in-transaction
      // recovery further down still handles the concurrent case.
      if (idempotencyKey !== undefined) {
        const prior = await deps.runInTx((tx) =>
          deps.agentStore.getScheduledTaskByIdempotencyKey(tx, idempotencyKey),
        );
        // Scoped like every other read in this service. The key embeds a
        // conversation-scoped inbound id so a cross-user collision would mean
        // the key space is broken, but resting the invariant on how callers
        // build keys is how it stops holding later.
        if (prior && prior.userId !== deps.userId) {
          throw new Error(
            `idempotency key ${idempotencyKey} resolves to another user's schedule — ` +
              "key space collision",
          );
        }
        if (prior) return ok({ id: prior.id, nextRunAt: prior.nextRunAt });
      }
      // Prompt-length cap — defence in depth (the tool schema enforces
      // the same limit, but the service is the contract for non-tool
      // callers like the wizard).
      if (args.prompt.length > MAX_PROMPT_LENGTH) {
        return err({
          kind: "prompt_too_long" as const,
          length: args.prompt.length,
          maxLength: MAX_PROMPT_LENGTH,
        });
      }

      const timezone = args.timezone ?? deps.defaultTimezone;

      // Timezone applies symmetrically to both kinds — recurring uses
      // it for cron interpretation, one-off uses it for display in
      // `list_tasks`. Validate ABOVE the kind branch so a bogus tz on
      // a one-off can't slip past `validateCron` and pollute the row.
      if (!isValidTimezone(timezone)) {
        return err({
          kind: "validation" as const,
          cause: { kind: "invalid_timezone" as const, timezone },
        });
      }

      let nextRunAt: Date;
      let cron: string | null;
      let lateness: Lateness;
      const kind: ScheduleKind = args.kind;

      if (args.kind === "recurring") {
        const validation = validateCron(args.cron, timezone);
        if (validation.isErr()) {
          return err({ kind: "validation" as const, cause: validation.error });
        }
        cron = args.cron;
        // Anchor from `now()` — the first fire is the next cron
        // occurrence after the create call lands.
        nextRunAt = computeNextRun(args.cron, timezone, new Date());
        lateness = args.lateness ?? { kind: "next_occurrence" };
      } else {
        const parsed = parseRunAt(args.runAt);
        if (parsed.isErr()) {
          return err(parsed.error);
        }
        cron = null;
        nextRunAt = parsed.value;
        lateness = args.lateness ?? { kind: "none" };
      }

      // The store's decoder enforces the same bounds; refuse them here as a value.
      if (lateness.kind === "grace" && !LatenessSchema.safeParse(lateness).success) {
        return err({
          kind: "invalid_grace" as const,
          seconds: lateness.seconds,
          minSeconds: MIN_GRACE_SECONDS,
          maxSeconds: MAX_GRACE_SECONDS,
        });
      }

      // Cap check + insert in one tx. REPEATABLE READ (the project
      // default) doesn't catch this predicate race — snapshot isolation
      // doesn't predicate-lock, so two concurrent creates can each see
      // `count = cap - 1` and both insert successfully, exceeding the
      // cap by one. Accepted at single-user scale (cap exceeded by 1 is
      // benign). When multi-tenant arrives, prevent it with an advisory
      // lock taken before the snapshot, not SERIALIZABLE — see
      // `.agents/rules/store-pattern.md`.
      //
      // Count includes disabled rows so a graveyard can't bypass the
      // cap by toggling. Uses `countScheduledTasks` (SELECT COUNT(*))
      // rather than `listScheduledTasks` so we don't pull every
      // column just to read `.length`.
      const result = await deps.runInTx(async (tx) => {
        // Recover a retry before the cap can reject it. The row a retry is
        // recovering counts toward `taskCap`, so checking the cap first makes
        // a replay at the limit report failure for a schedule that already
        // exists. Same ordering as `CodingService.delegate`, and in the same
        // transaction as the count so check and insert stay one unit of work.
        if (idempotencyKey !== undefined) {
          const prior = await deps.agentStore.getScheduledTaskByIdempotencyKey(tx, idempotencyKey);
          if (prior) {
            assertOwnedByCaller(prior, idempotencyKey);
            return ok({ id: prior.id, nextRunAt: prior.nextRunAt });
          }
        }
        const current = await deps.agentStore.countScheduledTasks(tx, deps.userId);
        if (current >= taskCap) {
          return err({
            kind: "task_cap_exceeded" as const,
            limit: taskCap,
            current,
          });
        }
        const values = {
          userId: deps.userId,
          profileId: deps.profileId,
          origin: await deps.spokenOrigin(tx),
          kind,
          cron,
          timezone,
          prompt: args.prompt,
          nextRunAt,
          enabled: true,
          lateness,
          source: "agent" as const,
        };
        let row: ScheduledTask;
        if (idempotencyKey === undefined) {
          row = await deps.agentStore.createScheduledTask(tx, values);
        } else {
          const created = await deps.agentStore.createOrRecoverScheduledTask(tx, {
            ...values,
            idempotencyKey,
          });
          // The conflict arm resolves against a row this transaction's
          // snapshot could not see — the one place a foreign row can actually
          // reach us, which the pre-check by construction cannot catch.
          if (created.kind === "recovered") assertOwnedByCaller(created.row, idempotencyKey);
          row = created.row;
        }
        return ok({ id: row.id, nextRunAt: row.nextRunAt });
      });

      if (result.isOk()) {
        log.info(
          { taskId: result.value.id, userId: deps.userId, kind, nextRunAt: result.value.nextRunAt },
          "scheduled task created",
        );
      }
      return result;
    },

    async list() {
      return deps.runInTx(async (tx) => {
        const rows = await deps.agentStore.listScheduledTasks(tx, deps.userId);
        const profiles = await deps.agentStore.listProfiles(tx, deps.userId);
        const shown = new Set(profiles.filter(visible).map((p) => p.id));
        return rows
          .filter((row) => shown.has(row.profileId) && deps.mayBeShown(row.origin))
          .map(toSummary);
      });
    },

    async remove(id) {
      // Two-step (get + delete) inside one tx so the ownership check
      // and the delete are atomic — no race window where another
      // request flips ownership between read and write at single-user
      // scale (not a real threat, but the right shape if we ever go
      // multi-user).
      return await deps.runInTx(async (tx) => {
        const row = await deps.agentStore.getScheduledTask(tx, id);
        const owner = row && (await deps.agentStore.getProfile(tx, row.profileId));
        if (
          !row ||
          row.userId !== deps.userId ||
          !owner ||
          !visible(owner) ||
          !deps.mayBeShown(row.origin)
        ) {
          return err({ kind: "not_found" as const, id });
        }
        await deps.agentStore.deleteScheduledTask(tx, id);
        log.info({ taskId: id, userId: deps.userId }, "scheduled task removed");
        return ok(undefined);
      });
    },
  };
}

function toSummary(row: ScheduledTask): ScheduledTaskSummary {
  return {
    id: row.id,
    kind: row.kind,
    cron: row.cron,
    prompt: row.prompt,
    timezone: row.timezone,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    enabled: row.enabled,
  };
}

function parseRunAt(runAt: string): Result<Date, SchedulingError> {
  // Reject ambiguity: ISO strings without an explicit tz marker (`Z`
  // or `±HH:MM`) are interpreted by `new Date()` in the host's
  // timezone, which is the server's tz — surprising for an LLM that
  // thought it was passing UTC. Require the tz to be explicit in the
  // string itself (consistent with `Temporal.Instant.from` semantics
  // adopted by the JS standards process).
  const hasTzMarker = /Z$|[+-]\d{2}:?\d{2}$/i.test(runAt);
  if (!hasTzMarker) {
    return err({
      kind: "invalid_run_at" as const,
      runAt,
      message:
        "runAt must be an ISO 8601 timestamp with an explicit timezone marker " +
        "(e.g. '2026-06-01T15:00:00Z' or '2026-06-01T15:00:00+01:00')",
    });
  }
  const date = new Date(runAt);
  if (Number.isNaN(date.getTime())) {
    return err({
      kind: "invalid_run_at" as const,
      runAt,
      message: "runAt is not a parseable ISO 8601 timestamp",
    });
  }
  // The fire's event carries the slot as an ISO instant, which has a four-digit year.
  if (date.getUTCFullYear() > 9999) {
    return err({
      kind: "invalid_run_at" as const,
      runAt,
      message: "runAt must fall before the year 10000 UTC",
    });
  }
  if (date.getTime() <= Date.now()) {
    return err({
      kind: "invalid_run_at" as const,
      runAt,
      message: "runAt must be in the future",
    });
  }
  return ok(date);
}
