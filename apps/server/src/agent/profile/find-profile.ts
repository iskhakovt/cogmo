/** Find the profile an operator named on a command line, by name or by id. */

import { err, ok, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import type { AgentStore, Profile } from "../store/index.js";

export type FindProfileError =
  | { kind: "unknown_profile"; known: ReadonlyArray<string> }
  /** An org profile and the user's own share the name. */
  | { kind: "ambiguous_profile"; ids: ReadonlyArray<string> };

/** Looks among the org profiles and the user's own. An id wins over a name. */
export async function findProfile(
  tx: Transaction,
  agentStore: Pick<AgentStore, "listProfiles">,
  args: { userId: string; nameOrId: string },
): Promise<Result<Profile, FindProfileError>> {
  const profiles = await agentStore.listProfiles(tx, args.userId);
  const byId = profiles.find((p) => p.id === args.nameOrId);
  if (byId !== undefined) return ok(byId);
  const [named, ...others] = profiles.filter((p) => p.name === args.nameOrId);
  if (named === undefined) {
    return err({ kind: "unknown_profile", known: profiles.map((p) => p.name) });
  }
  return others.length === 0
    ? ok(named)
    : err({ kind: "ambiguous_profile", ids: [named, ...others].map((p) => p.id) });
}
