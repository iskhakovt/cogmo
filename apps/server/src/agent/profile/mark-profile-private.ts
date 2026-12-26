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

export interface ProfileMark {
  /** `would_mark` is the answer to `apply: false`, which writes nothing. */
  kind: "marked" | "already_private" | "would_mark";
  /** The profile as it was before this call. */
  profile: Profile;
}

export async function markProfilePrivate(
  deps: MarkProfilePrivateDeps,
  args: { userId: string; nameOrId: string; apply: boolean },
): Promise<Result<ProfileMark, MarkProfilePrivateError>> {
  return deps.runInTx(async (tx) => {
    const found = await findProfile(tx, deps.agentStore, args);
    if (found.isErr()) return err(found.error);
    const profile = found.value;
    if ((await deps.agentStore.getDefaultProfile(tx))?.id === profile.id) {
      return err({ kind: "default_profile" });
    }
    if (profile.private) return ok({ kind: "already_private", profile });
    if (!args.apply) return ok({ kind: "would_mark", profile });
    const marked = await deps.agentStore.markProfilePrivate(tx, profile.id);
    return ok({ kind: marked ? "marked" : "already_private", profile });
  });
}
