/**
 * Start a run of a user's active pipeline: pin the active definition version,
 * give the run its own conversation, route the user's reachable sessions onto
 * it, and open the run on its first stage, whose `pipeline/stage.due` the same
 * transaction owes.
 *
 * `start_pipeline`'s tool call runs it. The run is looked up by the call's
 * idempotency key first, since the active version may have changed
 * since the attempt that committed; that attempt owed the first stage's event
 * with the run, so a recovery only reads the run back. A call with no key opens
 * a run each time.
 */

import { err, ok, type Result } from "neverthrow";
import type { Transaction, Transactor } from "../../db/index.js";
import { buildPipelineStageDueEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import {
  findReachableChats,
  isTab,
  type ReachableChatsDeps,
} from "../../transport/sessions/reachable-chats.js";
import { rotateSessions } from "../../transport/sessions/rotate-sessions.js";
import type { IsSomeoneThere } from "../../transport/someone-there.js";
import type { ReachableChannel, TransportStore } from "../../transport/store/index.js";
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
  agentStore: Pick<AgentStore, "claimNewestConversation" | "createConversation" | "getTurn">;
  transportStore: ReachableChatsDeps["transportStore"] &
    Pick<TransportStore, "findLeftChats" | "moveSession">;
  isSomeoneThere: IsSomeoneThere;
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
  | { kind: "no_gate_channel" }
  /** The chats that would do are ones the user left while the turn ran; `gates`: other chats remain, none showing gates. */
  | { kind: "chat_left"; gates: boolean };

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

/**
 * The chats that asked for the origin turn and whose user has since left them
 * (`/new`, `/resume`, `/end`, an idle reset): the user's move stands, so the
 * run doesn't take them back. A swap that commits after this read raises
 * `40001` on the run's own, and the retry reads it.
 */
async function findChatsLeftSince(
  deps: Pick<StartPipelineRunDeps, "agentStore" | "transportStore">,
  tx: Transaction,
  originTurnId: string | null,
): Promise<ReadonlyArray<Pick<ReachableChannel, "channelId" | "platformAddress">>> {
  if (originTurnId === null) return [];
  const turn = await deps.agentStore.getTurn(tx, originTurnId);
  if (turn === undefined) throw new Error(`pipeline start: no origin turn ${originTurnId}`);
  return deps.transportStore.findLeftChats(tx, turn);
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

      const reachable = await findReachableChats(deps, tx, args);
      const left = await findChatsLeftSince(deps, tx, args.originTurnId);
      const channels = reachable.filter(
        (ch) =>
          !left.some(
            (chat) =>
              chat.channelId === ch.channelId && chat.platformAddress === ch.platformAddress,
          ),
      );
      // A tab counts, open or closed: the run's page is what its user opens.
      if (left.length > 0 && !channels.some((chat) => isTab(chat) || deps.isSomeoneThere(chat))) {
        return err({ kind: "chat_left", gates: false });
      }
      if (channels.length === 0) return err({ kind: "no_reachable_channel" });
      const showsGates = (ch: ReachableChannel) => deps.gateChannelTypes.has(ch.channelType);
      const hasGates = definition.compiled.stages.some((stage) => stage.kind === "gate");
      if (hasGates && !channels.some(showsGates)) {
        return err(
          reachable.some(showsGates)
            ? { kind: "chat_left", gates: true }
            : { kind: "no_gate_channel" },
        );
      }

      await deps.agentStore.claimNewestConversation(tx, args.userId);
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
