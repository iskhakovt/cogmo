import pino from "pino";
import { defineConfig, type Options } from "tsup";
import { buildEgressChild } from "./src/skills/egress/child-bundle.js";
import { buildWasmChild } from "./src/skills/worker-wasm/child-bundle.js";
import { writeWorkflowBundle } from "./src/temporal/worker.js";

const OUT_DIR = "dist";

/**
 * The build for an output directory. The child processes are bundled into the
 * same directory, so a build elsewhere (`--out-dir`, `tsup-config.test.ts`)
 * gets its own copy and leaves `dist/` alone.
 */
export function tsupOptions(outDir: string): Options {
  return {
    // Each key is a bundle's path under the output directory, so every bundle
    // sits at its root beside the shared chunks. The Dockerfile's ENTRYPOINT
    // runs `dist/main.js` with `dist/otel.js` preloaded.
    entry: {
      index: "src/index.ts",
      main: "src/main.ts",
      otel: "src/otel.ts",
    },
    format: ["esm"],
    target: "node26",
    outDir,
    clean: true,
    sourcemap: true,
    // Bundle the workspace `@cogmo/contracts` (shipped as TS source) into the
    // output — it has no built JS to resolve at runtime. Its own runtime deps
    // (`@orpc/contract`, `zod`) are declared in this package's `dependencies` so
    // tsup externalizes them and the bundled contract code resolves them at
    // runtime — `@orpc/contract` is imported only by that bundled code, not by
    // `src/`, so don't drop it as "unused".
    noExternal: [/^@cogmo\//],
    // The hosts import the child bundlers only when they run from source.
    external: ["esbuild"],
    // The wasm child: `host.ts` forks `./wasm-child.mjs` relative to the
    // bundle the host is bundled into, so it goes at the output's root. It is
    // its own self-contained esbuild bundle, since under `--permission` it
    // can read nothing from `node_modules` (`child-bundle.ts`).
    // The egress proxy's process is one too, `./egress-child.cjs`, forked by
    // `egress/child-host.ts` under the same model.
    // The Temporal workflow bundle goes there too: the worker reads
    // `./workflow-bundle.js` beside the bundle it lands in, so the image
    // never runs the bundler (`productionWorkflowBundle`).
    onSuccess: async () => {
      await buildWasmChild({ sourceDir: "src/skills/worker-wasm", outDir });
      await buildEgressChild({ entry: "src/skills/egress/child-entry.ts", outDir });
      await writeWorkflowBundle(outDir, pino({ level: "warn" }));
    },
  };
}

// `overrides` carries the CLI's flags; `pnpm build` passes none.
export default defineConfig((overrides) => tsupOptions(overrides.outDir ?? OUT_DIR));
