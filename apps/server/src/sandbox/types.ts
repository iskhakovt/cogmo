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
 * The fewest CPUs a limit may name: one nano-CPU. Docker reads a
 * `NanoCpus` of 0 as unlimited, so a smaller limit would lift the cap.
 */
const MIN_CPUS = 1e-9;

/**
 * Resource caps. `cpus` is fractional CPUs (1.5 = 1.5 cores), from
 * `MIN_CPUS` to `MAX_CPUS`; `memory_bytes`
 * and `pids` map to Docker `HostConfig.Memory` and `HostConfig.PidsLimit` on
 * the local backend.
 *
 * `disk_bytes` is Daytona-only — local Docker has no built-in disk quota for
 * runc containers, so the supervisor silently ignores it. Omit to accept the
 * backend's default (Daytona Cloud: 3 GiB).
 */
export const ResourceLimitsSchema = z.object({
  cpus: z.number().min(MIN_CPUS).max(MAX_CPUS),
  memory_bytes: z.number().int().positive(),
  pids: z.number().int().positive(),
  disk_bytes: z.number().int().positive().optional(),
});
export type ResourceLimits = z.infer<typeof ResourceLimitsSchema>;
