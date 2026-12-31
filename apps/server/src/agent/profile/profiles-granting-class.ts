import type { Profile } from "../store/index.js";

/**
 * The names of the profiles whose memory scope names the class. A class named
 * in a scope can't be deleted, nor created where a scope names it already: the
 * new class would come with that scope's grant.
 */
export function profilesGrantingClass(
  profiles: ReadonlyArray<Pick<Profile, "name" | "memoryScope">>,
  className: string,
): string[] {
  return profiles
    .filter((p) => p.memoryScope?.profileClasses?.includes(className) === true)
    .map((p) => p.name);
}
