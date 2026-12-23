import {
  buildPipelineGateKeyboard,
  type PipelineGateInlineKeyboardMarkup,
} from "../../../agent/pipeline/gate-keyboard.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { ChannelAction, ChannelActionOutcomes } from "../../types.js";

type PostPipelineGate = Extract<ChannelAction, { kind: "post_pipeline_gate" }>;

type PipelineGateSendMessage = (
  chatId: number,
  text: string,
  opts: { reply_markup: PipelineGateInlineKeyboardMarkup },
) => Promise<unknown>;

const UNITS: ReadonlyArray<readonly [ms: number, suffix: string]> = [
  [604_800_000, "w"],
  [86_400_000, "d"],
  [3_600_000, "h"],
  [60_000, "m"],
];

/**
 * The timeout in the definition's own grammar: the largest unit it divides
 * evenly, otherwise the largest unit it reaches with one decimal place
 * (minutes for anything shorter), so "4.1m" and "0.5m" read back as written.
 */
export function formatGateTimeout(ms: number): string {
  const whole = UNITS.find(([size]) => ms >= size && ms % size === 0);
  if (whole) return `${ms / whole[0]}${whole[1]}`;
  const [size, suffix] = UNITS.find(([unit]) => ms >= unit) ?? [60_000, "m"];
  return `${Number((ms / size).toFixed(1))}${suffix}`;
}

/** Telegram rejects a message longer than this (counted here in UTF-16 units, which is conservative). */
const TELEGRAM_MESSAGE_LIMIT = 4096;

/**
 * The checkpoint message. Gate instructions may be up to 4,000 characters,
 * which with the header and footer can pass Telegram's limit — and a rejected
 * send would leave the gate with no buttons. The prompt is truncated to fit;
 * the header and the deadline always survive.
 */
export function buildPipelineGateText(
  event: Pick<PostPipelineGate, "pipelineName" | "stageId" | "prompt" | "timeoutMs">,
): string {
  const header = `🚦 Pipeline "${event.pipelineName}" — checkpoint "${event.stageId}"\n\n`;
  const footer = `\n\nWaiting up to ${formatGateTimeout(event.timeoutMs)} for your decision.`;
  const room = TELEGRAM_MESSAGE_LIMIT - header.length - footer.length;
  const prompt =
    event.prompt.length <= room
      ? event.prompt
      : `${event.prompt.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
  return header + prompt + footer;
}

/**
 * The Telegram adapter's `post_pipeline_gate` action: the checkpoint text and
 * its Approve / Cancel keyboard, posted to the session's chat.
 *
 * A failed send is logged and returns `post_failed`, never a throw: the gate
 * still resolves through its waiter's timeout action, so the run cannot wedge
 * on a keyboard that never appeared.
 */
export async function postPipelineGateKeyboard(args: {
  action: PostPipelineGate;
  sendMessage: PipelineGateSendMessage;
}): Promise<ChannelActionOutcomes["post_pipeline_gate"]> {
  const { action, sendMessage } = args;
  try {
    await sendMessage(Number(action.platformAddress), buildPipelineGateText(action), {
      reply_markup: buildPipelineGateKeyboard(action.runId, action.gateKey),
    });
    return "posted";
  } catch (err) {
    logger.warn(
      { err: loggableError(err), runId: action.runId, gateKey: action.gateKey },
      "telegram: failed to post pipeline gate keyboard; the gate will resolve on timeout",
    );
    return "post_failed";
  }
}
