/**
 * This integration file's Temporal: the shared dev server, its worker slot's
 * namespace and its own task queue, which `test/integration-setup-per-file.ts`
 * assigns before any test module loads.
 */
export function fileTemporal(): { address: string; namespace: string; taskQueue: string } {
  const { TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE, TEMPORAL_TASK_QUEUE } = process.env;
  if (
    TEMPORAL_ADDRESS === undefined ||
    TEMPORAL_NAMESPACE === undefined ||
    TEMPORAL_TASK_QUEUE === undefined
  ) {
    throw new Error("TEMPORAL_* is unset: test/integration-setup-per-file.ts did not run");
  }
  return {
    address: TEMPORAL_ADDRESS,
    namespace: TEMPORAL_NAMESPACE,
    taskQueue: TEMPORAL_TASK_QUEUE,
  };
}
