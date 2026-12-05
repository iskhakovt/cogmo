import { z } from "zod";

/**
 * Docker labels Cogmo injects on every container it creates or proxies.
 * Mirror of the lineage tracking in `containers` rows — the DB is authoritative,
 * labels enable orphan detection on the daemon side and survive Cogmo restarts.
 *
 * Schema is `Record<string, string>` because Docker labels are typed that way at the API
 * level; specific keys (`cogmo.managed`, `cogmo.instance`, `cogmo.root_task`,
 * `cogmo.parent`, `cogmo.depth`) are populated by the supervisor.
 */
export const ContainerLabelsSchema = z.record(z.string(), z.string());
export type ContainerLabels = z.infer<typeof ContainerLabelsSchema>;

/**
 * The most CPUs a limit may name. Every nano-CPU count up to it is a safe
 * integer (1e15 < 2^53), so a limit converts to `NanoCpus` exactly.
 */
const MAX_CPUS = 1_000_000;

/**
 * Resource caps. `cpus` is fractional CPUs (1.5 = 1.5 cores), at most
 * `MAX_CPUS`; `memory_bytes`
 * and `pids` map to Docker `HostConfig.Memory` and `HostConfig.PidsLimit` on
 * the local backend.
 *
 * `disk_bytes` is Daytona-only — local Docker has no built-in disk quota for
 * runc containers, so the supervisor silently ignores it. Omit to accept the
 * backend's default (Daytona Cloud: 3 GiB).
 */
export const ResourceLimitsSchema = z.object({
  cpus: z.number().positive().max(MAX_CPUS),
  memory_bytes: z.number().int().positive(),
  pids: z.number().int().positive(),
  disk_bytes: z.number().int().positive().optional(),
});
export type ResourceLimits = z.infer<typeof ResourceLimitsSchema>;

/**
 * The limits the local Docker backend admits a new task with (the proxy's
 * `registerTask`, the supervisor's `create`): `cpus` is at least one nano-CPU,
 * since Docker reads a `NanoCpus` of 0 as unlimited. Stored rows keep
 * `ResourceLimitsSchema`, so a row written under it stays readable.
 */
export const AdmittedResourceLimitsSchema = ResourceLimitsSchema.extend({
  cpus: z.number().min(1e-9).max(MAX_CPUS),
});
