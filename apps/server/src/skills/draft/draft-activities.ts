/**
 * The functions and activities that drive skill drafts
 * (design/skill-drafts.md → The workflow): `skill-draft`, an entity workflow
 * per draft, and the hourly `skill-draft-sweep`, which wakes every open one.
 */

import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import type { SkillDraftAt } from "../store/drafts.js";
import { type FinishDraftDeps, finishDraft } from "./finish-draft.js";
import { type OweDraftWakesDeps, oweDraftWakes } from "./owe-draft-wakes.js";
import { parkDraft } from "./park-draft.js";
import { type DraftView, readDraft } from "./read-draft.js";
import {
  type RegisterDraftDeps,
  type RegisterDraftOutcome,
  registerDraft,
} from "./register-draft.js";
import {
  type SettleDraftDeployDeps,
  type SettleDraftDeployOutcome,
  settleDraftDeploy,
} from "./settle-draft-deploy.js";
import {
  type SettleDraftTaskDeps,
  type SettleDraftTaskOutcome,
  settleDraftTask,
} from "./settle-draft-task.js";
import {
  type StartDraftTaskDeps,
  type StartDraftTaskOutcome,
  startDraftTask,
} from "./start-draft-task.js";

export const SKILL_DRAFT_SWEEP_ID = "skill-draft-sweep";

export function skillDraftFunctions(): RegisteredFunction[] {
  return [
    defineFunction({
      id: "skill-draft",
      trigger: "skills/draft.wake",
      workflowType: "skillDraftWorkflow",
      entity: { key: (data) => data.draftId },
    }),
    defineFunction({
      id: SKILL_DRAFT_SWEEP_ID,
      workflowType: "skillDraftSweepWorkflow",
      cron: { schedule: "20 * * * *", paused: false },
    }),
  ];
}

/** What the port that posts a card answers; anything but `posted` is tried again. */
export type DraftCardPosted = "posted" | "not_owed" | "moved" | "post_failed";

export type SkillDraftActivityDeps = StartDraftTaskDeps &
  RegisterDraftDeps &
  SettleDraftTaskDeps &
  SettleDraftDeployDeps &
  FinishDraftDeps &
  OweDraftWakesDeps & {
    postCard: (draftId: string) => Promise<DraftCardPosted>;
  };

export interface SkillDraftActivities {
  readDraft(draftId: string): Promise<DraftView>;
  postDraftCard(draftId: string): Promise<DraftCardPosted>;
  startDraftTask(draftId: string): Promise<StartDraftTaskOutcome>;
  settleDraftTask(draftId: string): Promise<SettleDraftTaskOutcome>;
  registerDraft(draftId: string): Promise<RegisterDraftOutcome>;
  settleDraftDeploy(draftId: string): Promise<SettleDraftDeployOutcome>;
  parkDraft(at: SkillDraftAt): Promise<boolean>;
  finishDraft(draftId: string): Promise<ActivityOutcome<void, never>>;
  oweDraftWakes(runId: string): Promise<number>;
}

export function createSkillDraftActivities(deps: SkillDraftActivityDeps): SkillDraftActivities {
  return {
    readDraft: (draftId) => readDraft(deps, draftId),
    postDraftCard: (draftId) => deps.postCard(draftId),
    startDraftTask: (draftId) => heartbeating((signal) => startDraftTask(deps, draftId, signal)),
    settleDraftTask: (draftId) => settleDraftTask(deps, draftId),
    registerDraft: (draftId) => heartbeating((signal) => registerDraft(deps, draftId, signal)),
    settleDraftDeploy: (draftId) => settleDraftDeploy(deps, draftId),
    parkDraft: (at) => parkDraft(deps, at),
    finishDraft: resultActivity(
      (draftId: string) => heartbeating((signal) => finishDraft(deps, draftId, signal)),
      { unreachable: "retryable" },
    ),
    oweDraftWakes: (runId) => oweDraftWakes(deps, runId),
  };
}
