/**
 * `cogmo pipeline <command>` — the operator's actions on a pipeline run. See
 * design/stage-workflow.md → `cogmo pipeline resume <run-id>`.
 */

import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import { resumePipelineRun } from "../agent/pipeline/resume-run.js";
import type { PipelineRunStore } from "../agent/pipeline/store/index.js";
import type { Transactor } from "../db/index.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { uuid } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface PipelineCliDeps {
  runInTx: Transactor;
  pipelineRunStore: Pick<PipelineRunStore, "getRun" | "getRunWithDefinition" | "nextGateWaiter">;
  owedEventStore: Pick<OwedEventStore, "record">;
}

export function pipelineCli(io: CliIo, loadDeps: LoadDeps<PipelineCliDeps>) {
  return subcommands({
    name: "pipeline",
    description: "Act on a pipeline run.",
    cmds: {
      resume: command({
        name: "resume",
        description:
          "Restart the timeout and reminders of the checkpoint a run is parked on; a running `cogmo serve` starts them.",
        args: {
          runId: positional({
            type: uuid("run-id"),
            displayName: "run-id",
            description: "The run's id.",
          }),
        },
        handler: async (args) => resume(args, await loadDeps(), io),
      }),
    },
  });
}

/**
 * 0 once the next waiter is owed; 1 for a run that isn't there, isn't parked on
 * a gate, or moved under the command.
 */
async function resume(args: { runId: string }, deps: PipelineCliDeps, io: CliIo): Promise<number> {
  const next = await resumePipelineRun(
    { runInTx: deps.runInTx, runStore: deps.pipelineRunStore, owedEvents: deps.owedEventStore },
    { runId: args.runId },
  );
  return match(next)
    .with({ kind: "moved" }, ({ waiter }) => {
      io.out(
        `Resumed run ${args.runId} at its checkpoint (waiter ${waiter}); a running \`cogmo serve\` starts its timeout.`,
      );
      return 0;
    })
    .with({ kind: "not_parked" }, ({ status }) => {
      io.err(`not_resumable: run ${args.runId} is ${status}, not parked at a checkpoint.`);
      return 1;
    })
    .with({ kind: "not_found" }, () => {
      io.err(`No pipeline run ${args.runId}.`);
      return 1;
    })
    .with({ kind: "superseded" }, ({ waiter }) => {
      io.err(
        `Another resume moved run ${args.runId} to waiter ${waiter} of its checkpoint; nothing changed.`,
      );
      return 1;
    })
    .with({ kind: "gate_moved" }, () => {
      io.err(`Run ${args.runId} moved to another checkpoint; nothing changed.`);
      return 1;
    })
    .exhaustive();
}
