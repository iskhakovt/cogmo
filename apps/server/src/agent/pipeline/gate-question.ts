import type { Transactor } from "../../db/index.js";
import { pipelineGateKey } from "../../temporal/events.js";
import type { Question, WaitingQuestions } from "../question.js";
import { gateButtons } from "./gate-keyboard.js";
import type { PipelineRunStore, PipelineRunWithDefinition } from "./store/index.js";
import { parseDurationMs } from "./types.js";

export interface LoadGateQuestionDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
}

/** What the gate `gateKey` asks, while the run is parked at it, whatever its waiter; null once it isn't. */
export async function loadGateQuestion(
  deps: LoadGateQuestionDeps,
  args: { runId: string; gateKey: string },
): Promise<Question | null> {
  const loaded = await deps.runInTx((tx) => deps.runStore.getRunWithDefinition(tx, args.runId));
  if (!loaded) return null;
  const { run } = loaded;
  const parked =
    run.status === "waiting_gate" &&
    pipelineGateKey(run.id, run.stageIndex, run.iteration) === args.gateKey;
  return parked ? gateQuestion(loaded) : null;
}

/** The gates a conversation's runs are parked at, oldest run first. */
export function waitingGates(deps: {
  runStore: Pick<PipelineRunStore, "listRunsParkedIn">;
}): WaitingQuestions {
  return async (tx, conversationId) =>
    (await deps.runStore.listRunsParkedIn(tx, conversationId)).map(gateQuestion);
}

/**
 * The question of the gate `run` is parked at, from the definition version it
 * pinned: its names, its instructions, if it has any, and its deadline.
 */
export function gateQuestion({ run, definition }: PipelineRunWithDefinition): Question {
  const stage = definition.compiled.stages[run.stageIndex];
  if (stage?.gate === undefined) {
    throw new Error(`run ${run.id} is parked at stage ${run.stageIndex}, which is no gate`);
  }
  const text = [
    `🚦 Pipeline "${definition.name}" — checkpoint "${stage.id}"`,
    stage.instructions ?? "",
    `Waiting up to ${formatGateTimeout(parseDurationMs(stage.gate.timeout))} for your decision.`,
  ].join("\n\n");
  return {
    text,
    buttons: gateButtons(run.id, pipelineGateKey(run.id, run.stageIndex, run.iteration)),
  };
}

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
