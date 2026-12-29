/** Replace a profile's tool set, org profiles included (`cogmo profile tools`). */

import { ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { AgentStore, Profile } from "../store/index.js";
import { type FindProfileError, findProfile } from "./find-profile.js";

export interface SetProfileToolsDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listProfiles" | "updateProfile">;
}

export async function setProfileTools(
  deps: SetProfileToolsDeps,
  args: { userId: string; nameOrId: string; toolSet: ReadonlyArray<string> },
): Promise<Result<Profile, FindProfileError>> {
  return deps.runInTx(async (tx) => {
    const found = await findProfile(tx, deps.agentStore, args);
    if (found.isErr()) return found;
    const updated = await deps.agentStore.updateProfile(tx, found.value.id, {
      toolSet: [...args.toolSet],
    });
    // The name isn't written, so its unique constraint can't fail.
    if (updated.isErr()) throw new Error("a tool set update reported a taken name");
    return ok(updated.value);
  });
}
