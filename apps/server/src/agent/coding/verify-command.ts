/**
 * A coding repo's verify command, and the no-op `true` stored for a repo that
 * has none (design/coding-delegation.md → Repo Registry). Every surface that
 * names the check says so with {@link NOTHING_CHECKED}.
 */

import { fitTo } from "../../util/string.js";

/** What `/repo add` stores when it is given no check command. */
export const NO_CHECK_COMMAND = "true";

export const NOTHING_CHECKED = "nothing is checked";

/** Whether the command tests anything: `true` and an empty command don't. */
export function hasCheck(verifyCommand: string): boolean {
  const command = verifyCommand.trim();
  return command !== "" && command !== NO_CHECK_COMMAND;
}

/** How much of a command a message shows: room for one under any channel's cap. */
const SHOWN_CHARS = 500;

/** The command for the owner to read, shortened when long, or that there is none. */
export function describeCheck(verifyCommand: string): string {
  return hasCheck(verifyCommand)
    ? fitTo(verifyCommand, SHOWN_CHARS)
    : `none, so ${NOTHING_CHECKED}`;
}
