import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { activateShownVersion } from "../../agent/pipeline/activate-shown-version.js";
import type { PipelineActivationTap } from "../../agent/pipeline/activation-request.js";
import {
  namesCurrentGate,
  type ParsedPipelineGateCallback,
} from "../../agent/pipeline/gate-keyboard.js";
import type { PipelineRunStore, PipelineStore } from "../../agent/pipeline/store/index.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { buildPipelineGateTapEvent, pipelineGateKey } from "../../temporal/events.js";
import type { TransportError } from "../transport-error.js";
import type { TransportContext } from "./context.js";

/**
 * What a pipeline's owner decides by a tap: the Approve / Cancel keyboard on a
 * run parked at `waiting_gate`, and the Activate button under a definition's
 * preview. Identity-checked against the definition's owner. Returns
 * `pipelines_disabled` when the store it needs isn't wired.
 */
export interface PipelinesNamespace {
  /**
   * Emit `pipeline/gate.resolved`, keyed on the gate and the decision, if
   * the button names the gate the run is parked on, so a leftover one from an
   * earlier gate is refused. The tapper is identified before the run
   * is looked up, so an unknown tapper learns nothing about which runs exist.
   * The status check is advisory; the resolver's conditional flip decides
   * races.
   */
  resolveGate(
    callback: ParsedPipelineGateCallback,
    tapperPlatformHandle: string,
  ): Promise<Result<{ runId: string; pipelineName: string; stageId: string }, TransportError>>;

  /**
   * Activate the version whose preview carried the tapped button. A preview
   * that is out of date activates nothing. A tapper who isn't the owner learns
   * nothing about which definitions exist.
   */
  activate(
    tap: PipelineActivationTap,
    tapperPlatformHandle: string,
  ): Promise<Result<{ name: string; version: number }, TransportError>>;
}

export function createPipelines(
  deps: Omit<TransportContext, "agentStore"> & {
    publisher: EventPublisher;
    pipelineRunStore: PipelineRunStore | undefined;
    pipelineStore: PipelineStore | undefined;
  },
): PipelinesNamespace {
  const { channelId, runInTx, transportStore, publisher, pipelineRunStore, pipelineStore } = deps;
  return {
    async resolveGate(callback, tapperPlatformHandle) {
      const { runId, action } = callback;
      if (!pipelineRunStore) return err({ code: "pipelines_disabled" as const });
      const checked = await runInTx(async (tx) => {
        const tapper = await transportStore.resolveUser(tx, channelId, tapperPlatformHandle);
        if (!tapper) return err({ code: "identity_rejected" as const });
        const loaded = await pipelineRunStore.getRunWithDefinition(tx, runId);
        if (!loaded) return err({ code: "pipeline_run_not_found" as const, runId });
        const { run, definition } = loaded;
        if (tapper.userId !== definition.userId) {
          return err({ code: "identity_rejected" as const });
        }
        if (run.status !== "waiting_gate" || !namesCurrentGate(callback, run)) {
          return err({ code: "pipeline_gate_not_pending" as const, runId, status: run.status });
        }
        return ok({
          gateKey: pipelineGateKey(run.id, run.stageIndex, run.iteration),
          pipelineName: definition.name,
          stageId: run.currentStage,
        });
      });
      if (checked.isErr()) return err(checked.error);
      const { gateKey, pipelineName, stageId } = checked.value;
      await publisher.send(
        buildPipelineGateTapEvent({
          runId,
          gateKey,
          decision: action === "approve" ? "approved" : "cancelled",
        }),
      );
      return ok({ runId, pipelineName, stageId });
    },

    async activate(tap, tapperPlatformHandle) {
      if (!pipelineStore) return err({ code: "pipelines_disabled" as const });
      const tapper = await runInTx((tx) =>
        transportStore.resolveUser(tx, channelId, tapperPlatformHandle),
      );
      if (!tapper) return err({ code: "identity_rejected" as const });
      const activated = await activateShownVersion(
        { runInTx, store: pipelineStore },
        { ...tap, userId: tapper.userId },
      );
      return activated.mapErr((error) =>
        match(error)
          .returnType<TransportError>()
          .with({ kind: "not_found" }, () => ({ code: "pipeline_not_found" }))
          .with({ kind: "outdated_preview" }, ({ name }) => ({
            code: "pipeline_preview_outdated",
            name,
          }))
          .exhaustive(),
      );
    },
  };
}
