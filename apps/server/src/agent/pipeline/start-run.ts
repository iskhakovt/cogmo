/**
 * Start a run of a user's active pipeline: pin the active definition version,
 * give the run its own conversation, route the user's reachable sessions onto
 * it, and open the run on its first stage, whose `pipeline/stage.due` the same
 * transaction owes.
 *
 * Runs inside `start_pipeline`'s durable step. The run is looked up by the
 * call's idempotency key first, since the active version may have changed
 * since the attempt that committed; that attempt owed the first stage's event
 * with the run, so a recovery only reads the run back. A call with no key opens
 * a run each time.
 */

import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { buildPipelineStageDueEvent } from "../../inngest/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { rotateSessions } from "../../transport/sessions/rotate-sessions.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AgentStore } from "../store/index.js";
import { oweFreshEvent } from "./owe-event.js";
import { findUnsupportedFeatures } from "./run-support.js";
import type { PipelineRunStore, PipelineStore } from "./store/index.js";
import type { PipelineDefinition } from "./types.js";

export interface StartPipelineRunDeps {
  runInTx: Transactor;
  pipelineStore: Pick<PipelineStore, "getActiveDefinition">;
  runStore: Pick<
    PipelineRunStore,
    "createRun" | "getRunByIdempotencyKey" | "getRunWithDefinition" | "insertOrRecoverRun"
  >;
  agentStore: Pick<AgentStore, "createConversation">;
  transportStore: Pick<TransportStore, "findReachableChannelsForUserProfile" | "swapSession">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /** Channel types whose adapter posts gate keyboards (`AdapterModule.pipelineGates`). */
  gateChannelTypes: ReadonlySet<string>;
}

export interface StartPipelineRunArgs {
  userId: string;
  profileId: string;
  name: string;
  /** The tool call's key; absent outside a retrying context. */
  idempotencyKey?: string;
  /** The turn whose tool call is starting the run; null outside a turn. */
  originTurnId: string | null;
}

export type StartPipelineRunError =
  | { kind: "not_active"; name: string }
  | { kind: "unsupported_features"; name: string; features: ReadonlyArray<string> }
  | { kind: "no_reachable_channel" }
  | { kind: "no_gate_channel" };

export interface StartedPipelineRun {
  runId: string;
  conversationId: string;
  name: string;
  version: number;
  firstStage: string;
  recovered: boolean;
}

function firstStageOf(definitionId: string, compiled: PipelineDefinition): string {
  const first = compiled.stages[0]?.id;
  // The definition schema requires at least one stage; a row that parsed
  // through `jsonbZod` cannot reach the throw.
  if (first === undefined) throw new Error(`pipeline definition ${definitionId} has no stages`);
  return first;
}

export async function startPipelineRun(
  deps: StartPipelineRunDeps,
  args: StartPipelineRunArgs,
): Promise<Result<StartedPipelineRun, StartPipelineRunError>> {
  const started = await deps.runInTx(
    async (tx): Promise<Result<StartedPipelineRun, StartPipelineRunError>> => {
      const key = args.idempotencyKey;
      const existing =
        key !== undefined ? await deps.runStore.getRunByIdempotencyKey(tx, key) : undefined;
      if (existing) {
        const pinned = await deps.runStore.getRunWithDefinition(tx, existing.id);
        if (!pinned) throw new Error(`pipeline run ${existing.id} lost its definition`);
        return ok({
          runId: existing.id,
          conversationId: existing.conversationId,
          name: pinned.definition.name,
          version: pinned.definition.version,
          firstStage: firstStageOf(pinned.definition.id, pinned.definition.compiled),
          recovered: true,
        });
      }

      const definition = await deps.pipelineStore.getActiveDefinition(tx, args.userId, args.name);
      if (!definition) return err({ kind: "not_active", name: args.name });

      const unsupported = findUnsupportedFeatures(definition.compiled);
      if (unsupported.length > 0) {
        return err({ kind: "unsupported_features", name: args.name, features: unsupported });
      }

      const channels = await deps.transportStore.findReachableChannelsForUserProfile(
        tx,
        args.userId,
        args.profileId,
      );
      if (channels.length === 0) return err({ kind: "no_reachable_channel" });
      const hasGates = definition.compiled.stages.some((stage) => stage.kind === "gate");
      if (hasGates && !channels.some((ch) => deps.gateChannelTypes.has(ch.channelType))) {
        return err({ kind: "no_gate_channel" });
      }

      const conversation = await deps.agentStore.createConversation(tx, {
        userId: args.userId,
        profileId: args.profileId,
        isPrivate: true,
      });
      await rotateSessions(deps, tx, { conversationId: conversation.id, channels });

      const run = {
        definitionId: definition.id,
        conversationId: conversation.id,
        stage: { id: firstStageOf(definition.id, definition.compiled), index: 0 },
        originTurnId: args.originTurnId,
      };
      const { kind, row } =
        key !== undefined
          ? await deps.runStore.insertOrRecoverRun(tx, { ...run, idempotencyKey: key })
          : { kind: "new" as const, row: await deps.runStore.createRun(tx, run) };
      if (kind === "new") {
        await oweFreshEvent(
          deps.owedEvents,
          tx,
          buildPipelineStageDueEvent({
            runId: row.id,
            conversationId: row.conversationId,
            stageIndex: row.stageIndex,
            iteration: row.iteration,
          }),
        );
      }
      return ok({
        runId: row.id,
        conversationId: row.conversationId,
        name: definition.name,
        version: definition.version,
        firstStage: row.currentStage,
        recovered: kind === "recovered",
      });
    },
  );
  if (started.isOk()) void deps.relay.wake();
  return started;
}
