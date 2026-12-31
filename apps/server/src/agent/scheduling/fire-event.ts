import { match } from "ts-pattern";
import { buildScheduledTaskFireEvent, buildSkillCronFireEvent } from "../../temporal/events.js";
import type { TargetedFire } from "../store/index.js";

/** The event that delivers a fire, under the id its tick owed it by. */
export function fireEvent({
  id,
  target,
  scheduledFor,
}: Pick<TargetedFire, "id" | "target" | "scheduledFor">) {
  const slot = { scheduledFor: scheduledFor.toISOString() };
  return match(target)
    .with({ kind: "task" }, ({ taskId }) => buildScheduledTaskFireEvent({ taskId, ...slot }))
    .with({ kind: "skill" }, ({ skillId, gitSha }) =>
      buildSkillCronFireEvent({ skillId, gitSha, fireId: id, ...slot }),
    )
    .exhaustive();
}
