import type { Transaction } from "../../db/index.js";
import type { SkillDraftStore } from "../../skills/store/drafts.js";
import type { CodingStore } from "../coding/store/index.js";
import type { PipelineRunStore } from "../pipeline/store/index.js";
import type { AgentStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { listLapsingEpochs } from "./rearm-cooldown-lapses.js";
import { listIdleReplies } from "./rearm-idle-timers.js";
import { listWaitingInbounds } from "./rearm-inbound.js";

export interface CountHandoverWorkDeps {
  agentStore: AgentStore;
  runStore: Pick<PipelineRunStore, "listRunsParkedAtGate" | "listRunningRuns">;
  codingStore: Pick<CodingStore, "listTasksForCutover">;
  draftStore: Pick<SkillDraftStore, "listOpenDraftIds">;
  idleTimeoutMs: number;
}

export type StepCounts = ReadonlyArray<{ step: string; count: number }>;

/**
 * How many items each step of `handover` finds, by the step's name and in the
 * order they run (`handover-steps.ts`), re-arming none. The settlements leave
 * out those the held turns will owe once the boot abandons them.
 */
export async function countHandoverWork(
  tx: Transaction,
  deps: CountHandoverWorkDeps,
  handover: Handover,
): Promise<StepCounts> {
  const { agentStore, runStore, codingStore, draftStore } = deps;
  const { createdAt } = handover;
  const bound = { createdBefore: createdAt };
  const count = async (step: string, items: Promise<ReadonlyArray<unknown>>) => ({
    step,
    count: (await items).length,
  });
  return [
    await count("held-turn", agentStore.listHeldChatTurns(tx, bound)),
    await count("turn-settlement", agentStore.listUnconsumedSettlements(tx, bound)),
    await count("idle-timer", listIdleReplies(tx, deps, handover)),
    await count("debounce-router", listWaitingInbounds(tx, deps, handover)),
    await count("cooldown-lapse", listLapsingEpochs(tx, deps, handover)),
    await count("scheduled-task-fire", agentStore.listOwedFires(tx, bound)),
    await count("pipeline-gate-waiter", runStore.listRunsParkedAtGate(tx, bound)),
    await count("coding-task", codingStore.listTasksForCutover(tx, createdAt)),
    await count("pipeline-stage-runner", runStore.listRunningRuns(tx, bound)),
    await count("skill-draft", draftStore.listOpenDraftIds(tx, bound)),
  ];
}
