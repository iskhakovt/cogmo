import type { SkillDraftStore } from "../../skills/store/drafts.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { StageRunStore } from "../pipeline/store/stage-runs.js";
import type { AgentStore } from "../store/index.js";
import { type FailTurnDeps, failTurn } from "../turn/fail-turn.js";
import { abandonHeldTurns } from "./abandon-held-turns.js";
import { fencedDispatcher, type HandoverFence } from "./handover-fence.js";
import type { OweAgainStore } from "./owe-again.js";
import { type RearmCodingTasksDeps, rearmCodingTasks } from "./rearm-coding-tasks.js";
import { rearmCooldownLapses } from "./rearm-cooldown-lapses.js";
import { type RearmGateWaitersDeps, rearmGateWaiters } from "./rearm-gate-waiters.js";
import { rearmIdleTimers } from "./rearm-idle-timers.js";
import { rearmInbound } from "./rearm-inbound.js";
import { rearmScheduledFires } from "./rearm-scheduled-fires.js";
import { rearmSettlements } from "./rearm-settlements.js";
import { rearmSkillDrafts } from "./rearm-skill-drafts.js";
import { type RearmStagesDeps, rearmStages } from "./rearm-stages.js";
import type { RearmStep } from "./run-cutover.js";

export interface HandoverStepsDeps {
  agentStore: AgentStore;
  runStore: RearmGateWaitersDeps["runStore"] & RearmStagesDeps["runStore"];
  stageRuns: StageRunStore;
  owedEvents: OweAgainStore;
  draftStore: Pick<SkillDraftStore, "listOpenDraftIds">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit" | "startRun">;
  idleTimeoutMs: number;
  coding: Omit<RearmCodingTasksDeps, "runInTx" | "fence" | "dispatcher" | "owedEvents">;
}

/** Events per transaction: at three parameters each, far below the 65,535 a statement takes. */
const OWED_BATCH = 1_000;

/**
 * Every step of a handover, in the order they run (design/temporal-rebuild.md
 * → The steps), each writing through `fence` alone. The held turns come first,
 * for the settlements they owe; the idle timers before the waiting inbounds,
 * so an inbound above a reply cancels its timer.
 */
export function handoverSteps(
  { coding, dispatcher, agentStore, ...stores }: HandoverStepsDeps,
  fence: HandoverFence,
): ReadonlyArray<RearmStep> {
  const { runInTx } = fence;
  const deps = {
    ...stores,
    runInTx,
    agentStore,
    turnStore: agentStore,
    owedBatch: OWED_BATCH,
    dispatcher: fencedDispatcher(fence, dispatcher),
  };
  const failDeps: FailTurnDeps = {
    ...deps,
    conversationStore: agentStore,
    // The relay starts after the handover and reads what the steps owe.
    relay: { wake: async () => undefined },
  };
  return [
    {
      name: "held-turn",
      rearm: (handover) =>
        abandonHeldTurns({ ...deps, failTurn: (args) => failTurn(failDeps, args) }, handover),
    },
    { name: "turn-settlement", rearm: (handover) => rearmSettlements(deps, handover) },
    { name: "idle-timer", rearm: (handover) => rearmIdleTimers(deps, handover) },
    { name: "debounce-router", rearm: (handover) => rearmInbound(deps, handover) },
    { name: "cooldown-lapse", rearm: (handover) => rearmCooldownLapses(deps, handover) },
    { name: "scheduled-task-fire", rearm: (handover) => rearmScheduledFires(deps, handover) },
    { name: "pipeline-gate-waiter", rearm: (handover) => rearmGateWaiters(deps, handover) },
    {
      name: "coding-task",
      rearm: (handover) => rearmCodingTasks({ ...coding, ...deps, fence }, handover),
    },
    { name: "pipeline-stage-runner", rearm: (handover) => rearmStages(deps, handover) },
    { name: "skill-draft", rearm: (handover) => rearmSkillDrafts(deps, handover) },
  ];
}
