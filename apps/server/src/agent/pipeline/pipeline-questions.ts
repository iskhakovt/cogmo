import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { buildPipelineGateTapEvent, pipelineGateKey } from "../../temporal/events.js";
import { findPageConversation } from "../conversation/find-page-conversation.js";
import {
  type AnsweredFrom,
  NOT_AUTHORIZED,
  type QuestionAnswerers,
  type QuestionOutcome,
} from "../question.js";
import type { AgentStore } from "../store/index.js";
import { activateShownVersion } from "./activate-shown-version.js";
import { parsePipelineActivationTap } from "./activation-request.js";
import { namesCurrentGate, parsePipelineGateCallback } from "./gate-keyboard.js";
import { gateQuestion } from "./gate-question.js";
import type { PipelineRunStatus, PipelineRunStore, PipelineStore } from "./store/index.js";

export interface GateQuestionsDeps {
  runInTx: Transactor;
  publisher: Pick<EventPublisher, "send">;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  agentStore: Pick<AgentStore, "getConversation">;
  answeredFrom: AnsweredFrom;
}

export interface ActivationQuestionsDeps {
  runInTx: Transactor;
  store: PipelineStore;
}

/** What a pipeline's owner decides on a run parked at a gate: Approve or Cancel. */
export function gateQuestions(deps: GateQuestionsDeps): QuestionAnswerers {
  return new Map([
    ["pipe", (code, userId) => answerGate(deps, code, userId)],
    ["pipe2", (code, userId) => answerGate(deps, code, userId)],
    ["pipe3", (code, userId) => answerGate(deps, code, userId)],
  ]);
}

/** What a pipeline's owner decides under a definition's preview: Activate. */
export function activationQuestions(deps: ActivationQuestionsDeps): QuestionAnswerers {
  return new Map([["pipeact", (code, userId) => answerActivation(deps, code, userId)]]);
}

/** What one message held when a gate's text was cut to fit it. */
const CUT_ABOVE = 4096;

/**
 * Emit `pipeline/gate.resolved`, keyed on the gate and the decision, if the
 * button names the gate the run is parked on. The check is advisory: the
 * resolver's conditional flip decides races, so the text says the decision was
 * sent, not that it won. An Approve under a text that was cut asks again, whole.
 */
async function answerGate(
  { runInTx, publisher, runStore, agentStore, answeredFrom }: GateQuestionsDeps,
  code: string,
  userId: string,
): Promise<QuestionOutcome | null> {
  const tap = parsePipelineGateCallback(code);
  if (tap === null) return null;
  const found = await runInTx(async (tx) => {
    const loaded = await runStore.getRunWithDefinition(tx, tap.runId);
    if (!loaded) return null;
    const { conversationId } = loaded.run;
    const answerable =
      answeredFrom === "chat" ||
      (await findPageConversation({ agentStore }, tx, { conversationId, userId })).isOk();
    return { loaded, theirs: loaded.definition.userId === userId && answerable };
  });
  if (!found) return replacedBy(`No pipeline run with id "${tap.runId.slice(0, 8)}…".`);
  if (!found.theirs) return NOT_AUTHORIZED;
  const { loaded } = found;
  const { run, definition } = loaded;
  if (run.status !== "waiting_gate" || !namesCurrentGate(tap, run)) {
    return replacedBy(gateNotPendingMessage(run.status));
  }
  const asked = gateQuestion(loaded);
  if (tap.action === "approve" && !tap.whole && asked.text.length > CUT_ABOVE) {
    const text = "This checkpoint was cut short here, so nothing was sent. It follows in full.";
    return { toast: text, question: { kind: "ask", text, asked } };
  }
  const { decision, toast, sent } = match(tap.action)
    .with("approve", () => ({
      decision: "approved" as const,
      toast: "Approved",
      sent: "✅ Approval sent",
    }))
    .with("cancel", () => ({
      decision: "cancelled" as const,
      toast: "Cancelling",
      sent: "❌ Cancellation sent",
    }))
    .exhaustive();
  await publisher.send(
    buildPipelineGateTapEvent({
      runId: run.id,
      gateKey: pipelineGateKey(run.id, run.stageIndex, run.iteration),
      decision,
    }),
  );
  const text = `${sent} for checkpoint "${run.currentStage}" of pipeline "${definition.name}".`;
  return { toast, question: { kind: "replace", text } };
}

/**
 * Activate the version whose preview carried the button. The message holds the
 * end of that preview, so it stays. Someone else's pipeline reads as gone.
 */
async function answerActivation(
  { runInTx, store }: ActivationQuestionsDeps,
  code: string,
  userId: string,
): Promise<QuestionOutcome | null> {
  const tap = parsePipelineActivationTap(code);
  if (tap === null) return null;
  const activated = await activateShownVersion({ runInTx, store }, { ...tap, userId });
  const text = activated.match(
    ({ name, version }) => `✅ Pipeline "${name}" version ${version} is active.`,
    (error) =>
      match(error)
        .with({ kind: "not_found" }, () => "This pipeline no longer exists.")
        .with(
          { kind: "outdated_preview" },
          ({ name }) =>
            `This preview of pipeline "${name}" is out of date, so nothing was activated. Ask for it again.`,
        )
        .exhaustive(),
  );
  return { toast: text, question: { kind: "follow", text } };
}

/** A gate that can't be decided any more: its message says why, and its buttons go. */
function replacedBy(text: string): QuestionOutcome {
  return { toast: text, question: { kind: "replace", text } };
}

/** Why a gate button can't act, told from where the run is. */
function gateNotPendingMessage(status: PipelineRunStatus): string {
  return match(status)
    .with(
      "waiting_gate",
      () => "This button is from an earlier checkpoint. Use the buttons on the latest one.",
    )
    .with(
      "running",
      "queued",
      "waiting_event",
      () => "This checkpoint was already decided, and the pipeline has moved on.",
    )
    .with("completed", () => "This pipeline run has already finished.")
    .with("cancelled", () => "This pipeline run was cancelled.")
    .with("failed", () => "This pipeline run stopped after a failure.")
    .exhaustive();
}
