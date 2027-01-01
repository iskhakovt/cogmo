import { createHash } from "node:crypto";
import { match } from "ts-pattern";
import { pipelineGateKey } from "../../temporal/events.js";
import { UUID_PATTERN } from "../../util/uuid.js";
import type { QuestionButton } from "../question.js";

/**
 * The buttons of a pipeline gate checkpoint.
 *
 * Approve / Cancel only. "Revise" means re-running the prior stage with the
 * user's feedback, which is a back-edge — it arrives with loop execution.
 *
 * The callback carries the run id plus a short token of a gate key, which fits
 * Telegram's 64-byte `callback_data` and lets the tap handler refuse buttons
 * left over from an earlier gate of the same run instead of applying them to
 * whichever gate the run is parked on now. Its prefix says which key the token
 * is of, and whether the message showed the gate whole:
 *
 * - `pipe3:` the gate's own key (`pipelineGateKey`), under the whole text;
 * - `pipe2:` the same key, from 3.x to 4.1, whose long texts were cut;
 * - `pipe:` the key that names the stage by slug, from 2.x, cut likewise.
 *
 * A token is compared only with its own form.
 */

export type PipelineGateAction = "approve" | "cancel";

/** First 8 hex chars of SHA-256 over the gate key — identifies one checkpoint within a run. */
export function gateToken(gateKey: string): string {
  return createHash("sha256").update(gateKey).digest("hex").slice(0, 8);
}

/** Which gate key a callback's token is of. */
export type PipelineGateTokenForm = "index" | "slug";

/** The run fields a gate's keys are made of. */
interface GateCursor {
  id: string;
  currentStage: string;
  stageIndex: number;
  iteration: number;
}

/** Whether `callback`'s button was posted for the gate at `run`'s cursor. */
export function namesCurrentGate(
  callback: Pick<ParsedPipelineGateCallback, "form" | "token">,
  run: GateCursor,
): boolean {
  const gateKey = match(callback.form)
    .with("index", () => pipelineGateKey(run.id, run.stageIndex, run.iteration))
    .with("slug", () => `${run.id}:${run.currentStage}:${run.iteration}`)
    .exhaustive();
  return gateToken(gateKey) === callback.token;
}

export function gateButtons(runId: string, gateKey: string): QuestionButton[] {
  const token = gateToken(gateKey);
  return [
    { label: "✅ Approve", code: encodePipelineGateCallback(runId, "approve", token) },
    { label: "❌ Cancel run", code: encodePipelineGateCallback(runId, "cancel", token) },
  ];
}

export function encodePipelineGateCallback(
  runId: string,
  action: PipelineGateAction,
  token: string,
): string {
  // `pipe3:` (6) + UUID (36) + `:` (1) + `approve` (7) + `:` (1) + token (8) = 59 bytes.
  return `pipe3:${runId}:${action}:${token}`;
}

const PARSE_REGEX = new RegExp(`^(pipe[23]?):(${UUID_PATTERN}):(approve|cancel):([0-9a-f]{8})$`);

export interface ParsedPipelineGateCallback {
  form: PipelineGateTokenForm;
  /** Whether its message showed the gate's text whole, however long. */
  whole: boolean;
  runId: string;
  action: PipelineGateAction;
  token: string;
}

/** Returns null on malformed input — the caller decides how to surface it. */
export function parsePipelineGateCallback(data: string): ParsedPipelineGateCallback | null {
  const m = PARSE_REGEX.exec(data);
  const runId = m?.[2];
  const action = m?.[3];
  const token = m?.[4];
  if (runId === undefined || token === undefined) return null;
  if (action !== "approve" && action !== "cancel") return null;
  const prefix = m?.[1];
  return {
    form: prefix === "pipe" ? "slug" : "index",
    whole: prefix === "pipe3",
    runId,
    action,
    token,
  };
}
