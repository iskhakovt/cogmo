/**
 * Docker labels Cogmo stamps on every object it manages — mirror the lineage
 * tracking in the `containers`, `networks` and `volumes` rows (design/sandbox.md
 * → Label Schema).
 */
export const LABEL_MANAGED = "cogmo.managed";
export const LABEL_INSTANCE = "cogmo.instance";
export const LABEL_ROOT_TASK = "cogmo.root_task";

/**
 * Marks a skills venv volume that every session running skill code has mounted
 * read-only since it was created. No lineage label: the volume outlives every
 * instance, and the reaper leaves it alone.
 */
export const SKILLS_VENVS_VOLUME_LABEL = {
  name: "cogmo.skills_venvs",
  value: "read-only",
} as const;

/**
 * The daemon listing filter for every object Cogmo manages, JSON-encoded as
 * the daemon reads it, so no caller can change it: dockerode types an object
 * filter's lists as mutable arrays.
 */
export const MANAGED_FILTER = JSON.stringify({ label: [`${LABEL_MANAGED}=true`] });
