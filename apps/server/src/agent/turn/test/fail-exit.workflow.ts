/**
 * The turn's exit write alone, for `fail-turn.integration.test.ts`: the real
 * `failTurnAndArm` activity under its retry policy, inside
 * `CancellationScope.nonCancellable` as `turnWorkflow` runs it. The retry
 * intervals are shortened so a run past five attempts takes seconds; the
 * attempt count is the policy's own. `hold` keeps the run open after the
 * write, for a test that terminates it there.
 */

import { CancellationScope, condition, proxyActivities } from "@temporalio/workflow";
import type { ActivityOutcome } from "../../../temporal/activity.js";
import { TURN_ACTIVITY_OPTIONS } from "../../handle-message/activity-options.js";
import {
  type ConversationNotFound,
  type FailTurnVerdict,
  type TurnActivities,
  type TurnFailKind,
  turnFailedWriteKey,
} from "../../handle-message/turn-activities.js";

const { failTurnAndArm } = proxyActivities<Pick<TurnActivities, "failTurnAndArm">>({
  ...TURN_ACTIVITY_OPTIONS.failTurnAndArm,
  retry: {
    ...TURN_ACTIVITY_OPTIONS.failTurnAndArm.retry,
    initialInterval: "100ms",
    maximumInterval: "200ms",
  },
});

export interface FailExitArgs {
  conversationId: string;
  executionKey: string;
  kind: TurnFailKind;
  hold: boolean;
}

export async function failExitTestWorkflow(
  args: FailExitArgs,
): Promise<ActivityOutcome<FailTurnVerdict, ConversationNotFound>> {
  const verdict = await CancellationScope.nonCancellable(() =>
    failTurnAndArm({
      conversationId: args.conversationId,
      executionKey: args.executionKey,
      kind: args.kind,
      writeKey: turnFailedWriteKey(args.executionKey),
    }),
  );
  if (args.hold) await condition(() => false);
  return verdict;
}
