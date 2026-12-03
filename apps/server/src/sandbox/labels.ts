/**
 * Docker labels Cogmo stamps on every object it manages — mirror the lineage
 * tracking in the `containers`, `networks` and `volumes` rows (design/sandbox.md
 * → Label Schema).
 */
export const LABEL_MANAGED = "cogmo.managed";
export const LABEL_INSTANCE = "cogmo.instance";
export const LABEL_ROOT_TASK = "cogmo.root_task";

/** The daemon listing filter for every object Cogmo manages. */
export const MANAGED_FILTER = { label: [`${LABEL_MANAGED}=true`] };
