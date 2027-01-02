import { match } from "ts-pattern";
import { UUID_PATTERN } from "../../util/uuid.js";

export type DeployAction = "approve" | "deny" | "disable" | "rollback";

/**
 * What a deploy message's button hands back. `id` is the deploy's, or the
 * skill's for disable. `skill2` says that the message showed the deploy whole;
 * one with `skill` buttons may have cut it.
 */
export function deployCode(id: string, action: DeployAction): string {
  // 52 of Telegram's 64 bytes, with the longest action.
  return `skill2:${id}:${action}`;
}

const CODE = new RegExp(`^(skill2?):(${UUID_PATTERN}):(approve|deny|disable|rollback)$`);

export type DeployTap =
  | { action: "approve"; pendingId: string; whole: boolean }
  | { action: "deny"; pendingId: string }
  | { action: "disable"; skillId: string }
  | { action: "rollback"; deployId: string };

/** Null for a code that isn't such a button's. */
export function parseDeployCode(code: string): DeployTap | null {
  const [, prefix, id, action] = CODE.exec(code) ?? [];
  if (id === undefined) return null;
  return match(action)
    .returnType<DeployTap | null>()
    .with("approve", () => ({ action: "approve", pendingId: id, whole: prefix === "skill2" }))
    .with("deny", () => ({ action: "deny", pendingId: id }))
    .with("disable", () => ({ action: "disable", skillId: id }))
    .with("rollback", () => ({ action: "rollback", deployId: id }))
    .otherwise(() => null);
}
