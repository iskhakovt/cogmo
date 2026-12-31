import { err, ok, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import { profilesGrantingClass } from "../profile/profiles-granting-class.js";
import type { AgentStore } from "../store/index.js";

/** Why a profile-class delete changed nothing. */
export type DeleteProfileClassRefusal =
  | { kind: "not_found" }
  | { kind: "restricted" }
  /** Profiles that have the class, and profiles whose memory scope names it. */
  | { kind: "in_use"; assigned: string[]; scoped: string[] }
  | { kind: "has_blocks"; keys: string[] };

/**
 * Delete one of the user's profile classes, and with it the core-memory
 * blocks scoped to the class. Refused while the class is restricted, while a
 * profile has it, and while a memory scope names it: a class made again under
 * the name would otherwise come with that scope's grant. Deleting blocks needs
 * `confirm`.
 *
 * Runs in the caller's transaction so the caller's identity check and the
 * delete see one snapshot.
 */
export async function deleteProfileClass(
  tx: Transaction,
  agentStore: Pick<
    AgentStore,
    "listCoreMemoryKeys" | "listProfileClasses" | "listProfiles" | "deleteProfileClass"
  >,
  args: { userId: string; name: string; confirm: boolean },
): Promise<Result<void, DeleteProfileClassRefusal>> {
  const { userId, name, confirm } = args;
  const cls = (await agentStore.listProfileClasses(tx, userId)).find((c) => c.name === name);
  if (cls === undefined) return err({ kind: "not_found" });
  if (cls.restricted) return err({ kind: "restricted" });
  const profiles = await agentStore.listProfiles(tx, userId);
  const scoped = profilesGrantingClass(profiles, name);
  const assigned = profiles
    .filter((p) => p.userId === userId && p.profileClass === name)
    .map((p) => p.name);
  if (scoped.length > 0 || assigned.length > 0) return err({ kind: "in_use", assigned, scoped });
  const keys = await agentStore.listCoreMemoryKeys(tx, userId, name);
  if (keys.length > 0 && !confirm) return err({ kind: "has_blocks", keys: [...keys] });
  const result = await agentStore.deleteProfileClass(tx, userId, name);
  if (result.isErr()) return err({ kind: "in_use", assigned: result.error.profiles, scoped: [] });
  if (!result.value.deleted) return err({ kind: "not_found" });
  return ok(undefined);
}
