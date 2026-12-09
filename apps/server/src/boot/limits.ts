/**
 * Coding-delegation sandboxes (devbase image). 2 cpu / 2 GiB fits
 * `claude` CLI + a TS compile + pnpm install. Read by the coding
 * orchestrators.
 */
export const DEFAULT_CODING_RESOURCE_LIMITS = {
  cpus: 2,
  memory_bytes: 2 * 1024 * 1024 * 1024,
  pids: 256,
} as const;
