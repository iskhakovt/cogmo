/**
 * Resource limits on a container create: the task's `ResourceLimits` are
 * injected where the create sets none, and are the cap where it sets one
 * (design/sandbox.md → Proxy Design → Create policy). `null` and `0` mean
 * absent. A negative value is denied, because the API reads it as
 * unlimited.
 */

import { err, ok, Result } from "neverthrow";
import type { ResourceLimits } from "../types.js";
import type { CreateHostConfig } from "./body-schemas.js";
import { denied, type ProxyRejection } from "./rejection.js";

/** The daemon's CFS period when `CpuPeriod` is absent, in microseconds. */
const DEFAULT_CPU_PERIOD = 100_000;
const NANOS_PER_CPU = 1_000_000_000n;

/** CPU as one quantity, in exactly one of the daemon's two forms. */
type CpuFields = { NanoCpus: number } | { CpuQuota: number; CpuPeriod?: number };

export type ResourceFields = {
  Memory: number;
  MemorySwap: number;
  PidsLimit: number;
} & CpuFields;

type ResourceRequest = Pick<
  CreateHostConfig,
  "Memory" | "MemorySwap" | "PidsLimit" | "NanoCpus" | "CpuQuota" | "CpuPeriod" | "ShmSize"
>;

/** The limits forwarded resource fields come to, as a child's row records them. */
export function effectiveLimits(fields: ResourceFields): ResourceLimits {
  return { cpus: cpusOf(fields), memory_bytes: fields.Memory, pids: fields.PidsLimit };
}

function cpusOf(cpu: CpuFields): number {
  return "NanoCpus" in cpu
    ? cpu.NanoCpus / Number(NANOS_PER_CPU)
    : cpu.CpuQuota / (cpu.CpuPeriod ?? DEFAULT_CPU_PERIOD);
}

/** The resource fields to forward in place of the request's. */
export function limitResources(
  host: ResourceRequest,
  limits: ResourceLimits,
): Result<ResourceFields, ProxyRejection> {
  return Result.combine([
    capped("HostConfig.Memory", host.Memory, limits.memory_bytes),
    capped("HostConfig.PidsLimit", host.PidsLimit, limits.pids),
    cpuQuantity(host, limits.cpus),
  ]).andThen(([memory, pids, cpu]) =>
    Result.combine([swapFor(host.MemorySwap, memory), shmWithin(host.ShmSize, memory)]).map(
      ([swap]) => ({ Memory: memory, MemorySwap: swap, PidsLimit: pids, ...cpu }),
    ),
  );
}

function capped(
  field: string,
  value: number | null | undefined,
  limit: number,
): Result<number, ProxyRejection> {
  const set = present(value);
  if (set === undefined) return ok(limit);
  if (set < 0) return err(denied(`${field} ${set} (unlimited)`));
  if (set > limit) return err(denied(`${field} ${set} above the task's limit of ${limit}`));
  return ok(set);
}

/**
 * The daemon refuses `NanoCpus` beside `CpuQuota`, so both together are
 * denied. With neither, `NanoCpus` is injected, rounded down to whole
 * nano-CPUs, and a lone `CpuPeriod` dropped, since a period means nothing
 * without a quota. A request is compared with the limit's exact value.
 * `registerTask` holds the limit to `AdmittedResourceLimitsSchema`'s range,
 * so the injected count is a safe integer of at least 1.
 */
function cpuQuantity(host: ResourceRequest, cpus: number): Result<CpuFields, ProxyRejection> {
  const limit = exactRatio(cpus);
  const nano = present(host.NanoCpus);
  const quota = present(host.CpuQuota);
  const period = present(host.CpuPeriod);
  if (period !== undefined && period < 0) return err(denied(`HostConfig.CpuPeriod ${period}`));
  if (nano !== undefined && quota !== undefined) {
    return err(denied("HostConfig.NanoCpus together with HostConfig.CpuQuota"));
  }
  if (quota !== undefined) return quotaWithin(quota, period, cpus, limit);
  if (nano === undefined) {
    return ok({ NanoCpus: Number((limit.numerator * NANOS_PER_CPU) / limit.denominator) });
  }
  if (nano < 0) return err(denied(`HostConfig.NanoCpus ${nano}`));
  if (BigInt(nano) * limit.denominator > limit.numerator * NANOS_PER_CPU) {
    return err(denied(`HostConfig.NanoCpus ${nano} above the task's limit of ${cpus} CPUs`));
  }
  return ok({ NanoCpus: nano });
}

/** `quota / period` CPUs against the limit. */
function quotaWithin(
  quota: number,
  period: number | undefined,
  cpus: number,
  limit: Ratio,
): Result<CpuFields, ProxyRejection> {
  if (quota < 0) return err(denied(`HostConfig.CpuQuota ${quota} (unlimited)`));
  const effective = period ?? DEFAULT_CPU_PERIOD;
  if (BigInt(quota) * limit.denominator > limit.numerator * BigInt(effective)) {
    return err(
      denied(
        `HostConfig.CpuQuota ${quota} per period ${effective} above the task's limit of ${cpus} CPUs`,
      ),
    );
  }
  return ok(period === undefined ? { CpuQuota: quota } : { CpuQuota: quota, CpuPeriod: period });
}

interface Ratio {
  numerator: bigint;
  denominator: bigint;
}

/**
 * A finite, non-negative double's exact value: its significand over a power
 * of two, read from the IEEE 754 bits.
 */
function exactRatio(value: number): Ratio {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const biased = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const significand = biased === 0 ? fraction : fraction | (1n << 52n);
  const exponent = Math.max(biased, 1) - 1075;
  return exponent >= 0
    ? { numerator: significand << BigInt(exponent), denominator: 1n }
    : { numerator: significand, denominator: 1n << BigInt(-exponent) };
}

/** Swap equal to memory: no swap beyond the memory limit. */
function swapFor(swap: number | null | undefined, memory: number): Result<number, ProxyRejection> {
  const set = present(swap);
  return set === undefined || set === memory
    ? ok(memory)
    : err(denied(`HostConfig.MemorySwap ${set} other than HostConfig.Memory ${memory}`));
}

function shmWithin(shm: number | null | undefined, memory: number): Result<void, ProxyRejection> {
  const set = present(shm);
  return set !== undefined && set > memory
    ? err(denied(`HostConfig.ShmSize ${set} above HostConfig.Memory ${memory}`))
    : ok(undefined);
}

function present(value: number | null | undefined): number | undefined {
  return value === null || value === undefined || value === 0 ? undefined : value;
}
