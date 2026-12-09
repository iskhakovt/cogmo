#!/usr/bin/env tsx
/**
 * Trim a `pnpm deploy --prod` tree of what the Temporal SDK ships for building
 * rather than running. The Dockerfile runs it on `/deploy` in the build stage.
 *
 * - `@temporalio/core-bridge` carries a prebuilt native module for five
 *   platforms plus its Rust source. Only this machine's Linux build stays: the
 *   build stage runs on the image's platform, and the loader picks
 *   `releases/<arch>-unknown-linux-gnu/index.node`.
 * - `@temporalio/worker` depends on webpack, SWC and their loaders for
 *   `bundleWorkflowCode`, which it imports lazily. The image's worker runs
 *   the workflow bundle the build wrote (`productionWorkflowBundle`), so those
 *   packages, and every package only they reach, go.
 *
 * The Dockerfile then runs `check-deploy.mjs` on the result, which fails the
 * build when anything kept needs a package this removed.
 *
 * Usage: tsx scripts/prune-deploy.ts <deploy-dir>
 */
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

/** `@temporalio/worker`'s dependencies that only `bundleWorkflowCode` loads. */
const BUNDLER_ONLY = new Set([
  "@swc/core",
  "memfs",
  "source-map-loader",
  "swc-loader",
  "unionfs",
  "webpack",
]);

const BRIDGE_TARGETS: Readonly<Record<string, string>> = {
  x64: "x86_64-unknown-linux-gnu",
  arm64: "aarch64-unknown-linux-gnu",
};

/** What the bridge needs beside `releases/` to load: its JS and typings. */
const BRIDGE_BUILD_ONLY = ["sdk-core", "src", "bridge-macros", "Cargo.toml", "Cargo.lock"];

const ManifestSchema = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

function manifest(packageDir: string): z.infer<typeof ManifestSchema> {
  return ManifestSchema.parse(JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")));
}

/** Node's lookup: `<dir>/node_modules/<name>` from `fromDir` up to the root. */
function resolvePackage(fromDir: string, name: string): string | null {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(dir) === dir) return null;
  }
}

/** Every package directory the deploy root's dependencies reach, but for the bundler's. */
function reachable(deployDir: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const pending = [realpathSync(deployDir)];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const pkg = manifest(dir);
    const names = Object.keys({
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    }).filter((name) => pkg.name !== "@temporalio/worker" || !BUNDLER_ONLY.has(name));
    for (const name of names) {
      const resolved = resolvePackage(dir, name);
      if (resolved !== null && !seen.has(resolved)) {
        seen.add(resolved);
        pending.push(resolved);
      }
    }
  }
  return seen;
}

/** The `.pnpm` store entry (`<store>/<entry>`) a package directory sits in, if any. */
function storeEntry(store: string, packageDir: string): string | null {
  if (!packageDir.startsWith(`${store}/`)) return null;
  const [entry] = packageDir.slice(store.length + 1).split("/");
  return entry ?? null;
}

function pruneBridge(store: string): void {
  const target = BRIDGE_TARGETS[process.arch];
  if (target === undefined) throw new Error(`no Temporal core bridge for ${process.arch}`);
  const bridges = readdirSync(store)
    .filter((entry) => entry.startsWith("@temporalio+core-bridge@"))
    .map((entry) => join(store, entry, "node_modules/@temporalio/core-bridge"));
  if (bridges.length === 0) throw new Error("no @temporalio/core-bridge in the deploy");
  for (const bridge of bridges) {
    const releases = join(bridge, "releases");
    if (!existsSync(join(releases, target, "index.node")))
      throw new Error(`${bridge} has no ${target} build`);
    for (const release of readdirSync(releases).filter((r) => r !== target))
      rmSync(join(releases, release), { recursive: true });
    for (const path of BRIDGE_BUILD_ONLY)
      rmSync(join(bridge, path), { recursive: true, force: true });
  }
}

function pruneBundler(store: string, deployDir: string): ReadonlyArray<string> {
  const kept = new Set([...reachable(deployDir)].flatMap((dir) => storeEntry(store, dir) ?? []));
  // Every directory but `node_modules` (pnpm's hoisted links) is a package's entry.
  const removed = readdirSync(store, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
    .map((entry) => entry.name)
    .filter((entry) => !kept.has(entry));
  if (!removed.some((entry) => entry.startsWith("webpack@")))
    throw new Error("webpack is still reachable from the deploy; check BUNDLER_ONLY");
  for (const entry of removed) rmSync(join(store, entry), { recursive: true });
  return removed;
}

const [deployDir] = process.argv.slice(2);
if (deployDir === undefined) throw new Error("usage: prune-deploy.ts <deploy-dir>");
const store = realpathSync(join(deployDir, "node_modules/.pnpm"));
pruneBridge(store);
const removed = pruneBundler(store, deployDir);
console.log(
  `pruned the core bridge to ${process.arch} and ${removed.length} bundler-only packages:`,
  removed.join(" "),
);
