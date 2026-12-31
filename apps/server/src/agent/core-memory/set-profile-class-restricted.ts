import { err, ok, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import type { AgentStore } from "../store/index.js";
import { IDENTITY_BLOCK_KEY } from "./scope.js";

/** Why a restricted-flag change changed nothing. */
export type SetProfileClassRestrictedRefusal =
  /** `opens` the class's memories to other profiles; `deletesIdentity`, the class's own override. */
  { kind: "unconfirmed"; opens: boolean; deletesIdentity: boolean } | { kind: "not_found" };

/**
 * Set or clear the `restricted` flag on one of the user's profile classes.
 * Unrestricting lets every profile read what the class has remembered so far,
 * so it needs `confirm`. Only a restricted class may override the shared
 * `identity` block, so unrestricting also deletes the class's override in the
 * same transaction, and reports whether there was one.
 *
 * Runs in the caller's transaction so the caller's identity check and the
 * write see one snapshot.
 */
export async function setProfileClassRestricted(
  tx: Transaction,
  agentStore: Pick<
    AgentStore,
    | "listCoreMemoryKeys"
    | "listProfileClasses"
    | "setProfileClassRestricted"
    | "deleteCoreMemoryBlock"
  >,
  args: { userId: string; name: string; restricted: boolean; confirm: boolean },
): Promise<Result<{ overrideDeleted: boolean }, SetProfileClassRestrictedRefusal>> {
  const { userId, name, restricted, confirm } = args;
  const cls = (await agentStore.listProfileClasses(tx, userId)).find((c) => c.name === name);
  if (cls === undefined) return err({ kind: "not_found" });
  const override =
    !restricted &&
    (await agentStore.listCoreMemoryKeys(tx, userId, name)).includes(IDENTITY_BLOCK_KEY);
  const opens = cls.restricted && !restricted;
  if ((opens || override) && !confirm) {
    return err({ kind: "unconfirmed", opens, deletesIdentity: override });
  }
  const result = await agentStore.setProfileClassRestricted(tx, userId, name, restricted);
  if (!result.updated) return err({ kind: "not_found" });
  if (override) {
    await agentStore.deleteCoreMemoryBlock(tx, {
      userId,
      profileClass: name,
      key: IDENTITY_BLOCK_KEY,
    });
  }
  return ok({ overrideDeleted: override });
}
