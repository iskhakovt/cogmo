/**
 * `cogmo temporal <command>`: the operator's side of the Temporal this
 * database's work runs on. See design/temporal-rebuild.md → The command.
 */

import { command, subcommands } from "cmd-ts";
import { match } from "ts-pattern";
import {
  type RebuildOutcome,
  type RebuildRefusal,
  type RecordRebuildDeps,
  recordRebuild,
} from "../agent/cutover/record-rebuild.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface TemporalCliDeps {
  /** Whether the database's work was ever handed to Temporal, read before any migration. */
  hasHandover(): Promise<boolean>;
  /** Migrates the database, then resolves what the rebuild runs on. */
  loadRebuild: LoadDeps<RecordRebuildDeps>;
}

export function temporalCli(io: CliIo, loadDeps: LoadDeps<TemporalCliDeps>) {
  return subcommands({
    name: "temporal",
    description: "Recover from a lost or replaced Temporal.",
    cmds: {
      rebuild: command({
        name: "rebuild",
        description:
          "Record that a new, empty Temporal namespace replaces the last one; the next `serve` re-arms unfinished work. Run it while `serve` is stopped.",
        args: {},
        handler: async () => rebuild(await loadDeps(), io),
      }),
    },
  });
}

async function rebuild(deps: TemporalCliDeps, io: CliIo): Promise<number> {
  if (!(await deps.hasHandover())) return refuse({ kind: "never_handed_over" }, io);
  const outcome = await recordRebuild(await deps.loadRebuild());
  return outcome.match(
    (recorded) => report(recorded, io),
    (refusal) => refuse(refusal, io),
  );
}

function report(outcome: RebuildOutcome, io: CliIo): number {
  return match(outcome)
    .with({ kind: "recorded" }, ({ cutoverId, namespaceId, counts }) => {
      io.out(`Recorded rebuild ${cutoverId} onto the Temporal namespace with id ${namespaceId}.`);
      io.out("To re-arm:");
      for (const { step, count } of counts) io.out(`  ${step}: ${count}`);
      io.out("start serve to re-arm");
      return 0;
    })
    .with({ kind: "already_recorded" }, () => {
      io.out("already recorded; start serve");
      return 0;
    })
    .exhaustive();
}

function refuse(refusal: RebuildRefusal, io: CliIo): number {
  io.err(
    match(refusal)
      .with(
        { kind: "never_handed_over" },
        () =>
          "Nothing was handed to Temporal yet, so there is nothing to rebuild. Start `serve`, " +
          "which does the upgrade (deploy.md → Upgrading to the Temporal major).",
      )
      .with(
        { kind: "serve_running" },
        () => "A `serve` is running on this database. Stop it, then run this again.",
      )
      .with(
        { kind: "namespace_in_force" },
        ({ namespaceId }) =>
          `The namespace with id ${namespaceId} holds this database's live work. If the database ` +
          "was restored, or Temporal is not trusted, create the namespace again first " +
          "(deploy.md → Losing Temporal's databases).",
      )
      .with(
        { kind: "namespace_superseded" },
        ({ namespaceId }) =>
          `An earlier rebuild left the namespace with id ${namespaceId}. Create it again first ` +
          "(deploy.md → Losing Temporal's databases).",
      )
      .with(
        { kind: "namespace_not_empty" },
        ({ namespaceId, workflows, schedules }) =>
          `The namespace with id ${namespaceId} is not empty: ${workflows} workflows and ` +
          `${schedules} Schedules. It is another deployment's, or has taken work; check ` +
          "TEMPORAL_ADDRESS and TEMPORAL_NAMESPACE, or create the namespace again " +
          "(deploy.md → Losing Temporal's databases).",
      )
      .with(
        { kind: "namespace_unreadable" },
        ({ reason }) =>
          `Temporal couldn't count what the namespace holds (${reason}). A namespace created ` +
          "moments ago takes a few seconds to answer: run this again.",
      )
      .with({ kind: "temporal_unusable" }, ({ reason }) => reason)
      .exhaustive(),
  );
  return 1;
}
