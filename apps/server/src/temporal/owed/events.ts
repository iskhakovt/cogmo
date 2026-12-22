/**
 * The events code may owe (design/owed-events.md → Recording): recorded in
 * the transaction that commits their effect and relayed to the publisher
 * after it. Each entry has a consumer guard in the doc's Consumer guards
 * table; an `EventPublisher.send` of one of these after a commit is the bug
 * class the owed event exists for.
 */

import { z } from "zod";
import type { DefinedEvent } from "../../inngest/durable.js";
import {
  boundaryResolvedEvent,
  codingTaskCliDone,
  codingTaskFailed,
  codingTaskPlanApproved,
  codingTaskPresubmitRefused,
  codingTaskPrOpened,
  codingTaskPushed,
  codingTaskStart,
  codingTaskVerifyComplete,
  conversationCooldownLapseArmed,
  inboundArrived,
  inboundReady,
  pipelineGatePending,
  pipelineGateSettled,
  pipelineStageDue,
  scheduledTaskFire,
  skillCronFire,
  turnResumeRequested,
  turnWake,
} from "../../inngest/events.js";

export const OWED_EVENT_TYPES = [
  inboundArrived,
  boundaryResolvedEvent,
  scheduledTaskFire,
  skillCronFire,
  inboundReady,
  codingTaskStart,
  codingTaskPlanApproved,
  codingTaskCliDone,
  codingTaskPresubmitRefused,
  codingTaskVerifyComplete,
  codingTaskPushed,
  codingTaskPrOpened,
  codingTaskFailed,
  turnWake,
  conversationCooldownLapseArmed,
  turnResumeRequested,
  pipelineGatePending,
  pipelineGateSettled,
  pipelineStageDue,
] as const;

type OwedEventName = (typeof OWED_EVENT_TYPES)[number]["name"];

/** An event that may be owed, as the builders in `inngest/events.ts` return it, with its id. */
export type OwedEvent = Extract<DefinedEvent, { name: OwedEventName }> & { id: string };

/** What a row stores of an owed event: its name and data, the id being the row's key. */
export const OwedEventSchema = z.discriminatedUnion("name", [
  z.object({ name: z.literal(inboundArrived.name), data: inboundArrived.schema }),
  z.object({ name: z.literal(boundaryResolvedEvent.name), data: boundaryResolvedEvent.schema }),
  z.object({ name: z.literal(scheduledTaskFire.name), data: scheduledTaskFire.schema }),
  z.object({ name: z.literal(skillCronFire.name), data: skillCronFire.schema }),
  z.object({ name: z.literal(inboundReady.name), data: inboundReady.schema }),
  z.object({ name: z.literal(codingTaskStart.name), data: codingTaskStart.schema }),
  z.object({ name: z.literal(codingTaskPlanApproved.name), data: codingTaskPlanApproved.schema }),
  z.object({ name: z.literal(codingTaskCliDone.name), data: codingTaskCliDone.schema }),
  z.object({
    name: z.literal(codingTaskPresubmitRefused.name),
    data: codingTaskPresubmitRefused.schema,
  }),
  z.object({
    name: z.literal(codingTaskVerifyComplete.name),
    data: codingTaskVerifyComplete.schema,
  }),
  z.object({ name: z.literal(codingTaskPushed.name), data: codingTaskPushed.schema }),
  z.object({ name: z.literal(codingTaskPrOpened.name), data: codingTaskPrOpened.schema }),
  z.object({ name: z.literal(codingTaskFailed.name), data: codingTaskFailed.schema }),
  z.object({ name: z.literal(turnWake.name), data: turnWake.schema }),
  z.object({
    name: z.literal(conversationCooldownLapseArmed.name),
    data: conversationCooldownLapseArmed.schema,
  }),
  z.object({ name: z.literal(turnResumeRequested.name), data: turnResumeRequested.schema }),
  z.object({ name: z.literal(pipelineGatePending.name), data: pipelineGatePending.schema }),
  z.object({ name: z.literal(pipelineGateSettled.name), data: pipelineGateSettled.schema }),
  z.object({ name: z.literal(pipelineStageDue.name), data: pipelineStageDue.schema }),
]);

export type OwedEventBody = z.infer<typeof OwedEventSchema>;
