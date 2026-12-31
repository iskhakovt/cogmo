import { err, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import type { CreateProfileClassError } from "../store/errors.js";
import type { AgentStore, ProfileClass } from "../store/index.js";
import { profilesGrantingClass } from "./profiles-granting-class.js";

/** Memory scopes name the class already, though it doesn't exist. */
export interface ClassNamedInScope {
  kind: "named_in_scope";
  profiles: string[];
}

/** Register a profile class for the user. */
export async function createProfileClass(
  tx: Transaction,
  agentStore: Pick<AgentStore, "listProfiles" | "listProfileClasses" | "createProfileClass">,
  args: { userId: string; name: string; description: string },
): Promise<Result<ProfileClass, CreateProfileClassError | ClassNamedInScope>> {
  const { userId, name } = args;
  const taken = (await agentStore.listProfileClasses(tx, userId)).some((c) => c.name === name);
  // The store reports a taken name, whose scopes grant it rightly.
  const granting = taken
    ? []
    : profilesGrantingClass(await agentStore.listProfiles(tx, userId), name);
  if (granting.length > 0) return err({ kind: "named_in_scope", profiles: granting });
  return agentStore.createProfileClass(tx, args);
}
