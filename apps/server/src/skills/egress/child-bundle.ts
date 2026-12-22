import { join } from "node:path";
import { build } from "esbuild";

/** The bundle's file name. */
export const EGRESS_CHILD_FILE = "egress-child.cjs";

/**
 * Bundles `entry` as the egress proxy's process, every dependency inlined:
 * under `--permission` it can read nothing but its own file and its socket's
 * directory. CommonJS, as most of mockttp's dependencies are.
 *
 * The build writes `child-entry.ts`'s bundle beside the bundled host
 * (`tsup.config.ts`); a host running from source writes it to a temporary
 * directory (`child-host.ts`).
 */
export async function buildEgressChild(opts: { entry: string; outDir: string }): Promise<void> {
  await build({
    entryPoints: [opts.entry],
    outfile: join(opts.outDir, EGRESS_CHILD_FILE),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node26",
    logLevel: "warning",
  });
}
