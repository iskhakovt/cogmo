import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { buildSkillRunReturnedEvent } from "../../temporal/events.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { hasResult } from "../skill-result.js";
import { type SkillSourceCacheEntry, schemaIssues } from "../source-cache.js";
import type {
  ExecutedOutcome,
  FinishRunTransition,
  SkillRunVerdict,
  SkillStore,
} from "../store/index.js";
import { finishedVerdictOf, reconstructFinishedResult, type SkillRunResult } from "./run-result.js";

/**
 * The `executed → finished` transition: validate the executed output against
 * the manifest's `outputs` schema and settle the run's terminal status. An
 * output the schema refuses is an `output_invalid` error that keeps the
 * output, since the skill's effects happened. Validation is pure, so a
 * recovered `executed` row reaches the verdict the original attempt would
 * have. A concurrent attempt that finished the row first wins: its settled
 * result is returned.
 *
 * A scheduled run that returned something owes its user a message
 * (design/skills-runs.md → Scheduled results), recorded with the finish. The runner
 * is built before the relay, so one of its passes, every 30 s, sends the event.
 */
export async function finishRun(
  deps: {
    store: SkillStore;
    runInTx: Transactor;
    owedEvents: Pick<OwedEventStore, "record">;
  },
  args: {
    runId: string;
    skillName: string;
    cached: SkillSourceCacheEntry;
    executed: ExecutedOutcome;
  },
): Promise<SkillRunResult> {
  const { runId } = args;
  const verdict = match(args.executed)
    .returnType<SkillRunVerdict>()
    .with({ kind: "error" }, ({ error }) => ({ status: "error", error }))
    .with({ kind: "output" }, ({ output }) =>
      validateOutput(args.cached, output, args.skillName).match(
        () => ({ status: "success", output }),
        (message) => ({ status: "error", error: { kind: "output_invalid", message, output } }),
      ),
    )
    .exhaustive();

  const transition = await deps.runInTx(async (tx) => {
    const finished = await deps.store.transitionToFinished(tx, { id: runId, verdict });
    if (finished.kind === "transitioned" && owesMessage(finished.run, verdict)) {
      const { skillId } = finished.run;
      const refused = refusedOf(
        await deps.owedEvents.record(tx, [buildSkillRunReturnedEvent({ skillId, runId })]),
      );
      // The id is the run's, which finishes once, so nothing recorded it before.
      if (refused.length > 0) throw new Error(`skill run ${runId}: its message was refused`);
    }
    return finished;
  });

  return match(transition)
    .with({ kind: "transitioned" }, () => reconstructFinishedResult(runId, verdict))
    .with({ kind: "already_finished" }, ({ row }) =>
      reconstructFinishedResult(runId, finishedVerdictOf(row)),
    )
    .exhaustive();
}

/** Whether the run's user gets its result as a message: no one waits for a cron run's. */
function owesMessage(
  run: Extract<FinishRunTransition, { kind: "transitioned" }>["run"],
  verdict: SkillRunVerdict,
): boolean {
  return (
    run.trigger === "cron" &&
    !run.shadow &&
    verdict.status === "success" &&
    hasResult(verdict.output)
  );
}

/** Err with why `output` fails the manifest's `outputs` schema; ok when it declares none. */
function validateOutput(
  cached: SkillSourceCacheEntry,
  output: unknown,
  skillName: string,
): Result<void, string> {
  const validator = cached.outputsValidator;
  if (validator === undefined || validator(output)) return ok(undefined);
  return err(
    `output failed schema validation for skill '${skillName}': ${schemaIssues(validator).join("; ")}`,
  );
}
