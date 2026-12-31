/**
 * `cogmo pipeline <command>` — the operator's actions on a pipeline: activating
 * a version (design/pipelines.md → Definition Lifecycle) and resuming a run
 * (design/stage-workflow.md → `cogmo pipeline resume <run-id>`).
 */

import { randomUUID } from "node:crypto";
import { command, positional, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import { activateShownVersion } from "../agent/pipeline/activate-shown-version.js";
import { activationRequest, loadPipelineStanding } from "../agent/pipeline/activation-request.js";
import { resumePipelineRun } from "../agent/pipeline/resume-run.js";
import type { PipelineRunStore, PipelineStore } from "../agent/pipeline/store/index.js";
import type { Transactor } from "../db/index.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { identifier, intAtLeast, optionalOption, uuid } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface PipelineCliDeps {
  runInTx: Transactor;
  /** The deployment's owner, whose pipelines these are. */
  user: { id: string };
  pipelineStore: Pick<
    PipelineStore,
    "getDefinition" | "getDefinitionByName" | "getActiveDefinition" | "activateDefinition"
  >;
  pipelineRunStore: Pick<PipelineRunStore, "getRun" | "getRunWithDefinition" | "nextGateWaiter">;
  owedEventStore: Pick<OwedEventStore, "record">;
}

export function pipelineCli(io: CliIo, loadDeps: LoadDeps<PipelineCliDeps>) {
  return subcommands({
    name: "pipeline",
    description: "Activate a pipeline, or act on a run of one.",
    cmds: {
      activate: command({
        name: "activate",
        description:
          "Show a pipeline's preview and the code that activates it; with that code, activate it.",
        args: {
          name: positional({
            type: identifier("name"),
            displayName: "name",
            description: "The pipeline's name.",
          }),
          revision: optionalOption({
            long: "revision",
            type: intAtLeast(1),
            description: "The version to activate; the latest by default.",
          }),
          code: optionalOption({
            long: "code",
            type: identifier("code"),
            description: "The code under the preview you read.",
          }),
        },
        handler: async (args) => activate(args, await loadDeps(), io),
      }),
      resume: command({
        name: "resume",
        description:
          "Restart the stage a run stopped at, or the timeout and reminders of the checkpoint it is parked on; a running `cogmo serve` starts them.",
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
 * 0 once the preview is printed or the version is active; 1 for a pipeline or
 * version that isn't there, or, for a version that isn't active, a code of
 * another preview.
 */
async function activate(
  args: { name: string; revision: number | undefined; code: string | undefined },
  { runInTx, pipelineStore: store, user }: PipelineCliDeps,
  io: CliIo,
): Promise<number> {
  const request = await runInTx(async (tx) => {
    const row = await store.getDefinitionByName(tx, user.id, args.name, args.revision);
    const standing = await loadPipelineStanding(tx, store, { userId: user.id, name: args.name });
    return row && standing ? activationRequest(row, standing) : null;
  });
  if (request === null) {
    io.err(`No such version of a pipeline named "${args.name}".`);
    return 1;
  }
  const { definitionId, version, preview, token } = request;
  if (args.code === undefined) {
    io.out(
      `${preview}\n\nThis is version ${version}. To activate it: cogmo pipeline activate ${args.name} --revision ${version} --code ${token}`,
    );
    return 0;
  }
  const activated = await activateShownVersion(
    { runInTx, store },
    { userId: user.id, definitionId, token: args.code },
  );
  return activated.match(
    () => {
      io.out(`Pipeline "${args.name}" version ${version} is active.`);
      return 0;
    },
    (error) =>
      match(error)
        .with({ kind: "not_found" }, () => {
          io.err(`No such version of a pipeline named "${args.name}".`);
          return 1;
        })
        .with({ kind: "outdated_preview" }, () => {
          io.err(
            "That code is of another preview, so nothing was activated. Run the command without --code to read this one.",
          );
          return 1;
        })
        .exhaustive(),
  );
}

/**
 * 0 once the stage's job or the gate's next waiter is owed; 1 for a run that
 * isn't there, is over, has its stage's turn held, or moved under the command.
 */
async function resume(args: { runId: string }, deps: PipelineCliDeps, io: CliIo): Promise<number> {
  // One id per invocation, minted before the first attempt and reused by the
  // transaction's retries.
  const resumeId = randomUUID();
  const next = await resumePipelineRun(
    { runInTx: deps.runInTx, runStore: deps.pipelineRunStore, owedEvents: deps.owedEventStore },
    { runId: args.runId, resumeId },
  );
  return match(next)
    .with({ kind: "stage_due" }, ({ stageIndex }) => {
      io.out(
        `Resumed run ${args.runId} at stage ${stageIndex}; a running \`cogmo serve\` starts it.`,
      );
      return 0;
    })
    .with({ kind: "turn_held" }, ({ conversationId }) => {
      io.err(
        `turn_held: run ${args.runId}'s stage has a turn in progress; nothing sent. Retry a paused turn with \`cogmo turn resume ${conversationId}\`, or fail the turn and its run with \`cogmo turn abandon ${conversationId}\`.`,
      );
      return 1;
    })
    .with({ kind: "not_resumable" }, ({ status }) => {
      io.err(`not_resumable: run ${args.runId} is ${status}.`);
      return 1;
    })
    .with({ kind: "moved" }, ({ waiter }) => {
      io.out(
        `Resumed run ${args.runId} at its checkpoint (waiter ${waiter}); a running \`cogmo serve\` starts its timeout.`,
      );
      return 0;
    })
    .with({ kind: "not_parked" }, ({ status }) => {
      io.err(`Run ${args.runId} left its checkpoint and is ${status}; nothing changed.`);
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
