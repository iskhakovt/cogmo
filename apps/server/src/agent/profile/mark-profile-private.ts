/** Mark a profile private, for good (`cogmo profile private`, design/agents.md → Private Profiles). */

import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { AgentStore, Profile } from "../store/index.js";
import { type FindProfileError, findProfile } from "./find-profile.js";

export type MarkProfilePrivateError =
  | FindProfileError
  /** New chats and skill runs from the command line start under it. */
  | { kind: "default_profile" };

export interface MarkProfilePrivateDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listProfiles" | "getDefaultProfile" | "markProfilePrivate">;
}

/**
 * The profile, and whether this call marked it. `apply: false` answers the
 * same and writes nothing, so what it would do can be shown first.
 */
export async function markProfilePrivate(
  deps: MarkProfilePrivateDeps,
  args: { userId: string; nameOrId: string; apply: boolean },
): Promise<Result<{ profile: Profile; marked: boolean }, MarkProfilePrivateError>> {
  return deps.runInTx(async (tx) => {
    const found = await findProfile(tx, deps.agentStore, args);
    if (found.isErr()) return err(found.error);
    const profile = found.value;
    if ((await deps.agentStore.getDefaultProfile(tx))?.id === profile.id) {
      return err({ kind: "default_profile" });
    }
    const marked = args.apply && (await deps.agentStore.markProfilePrivate(tx, profile.id));
    return ok({ profile, marked });
  });
}
