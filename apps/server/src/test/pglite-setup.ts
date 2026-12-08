/// <reference path="../../test/vitest.d.ts" />
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";

const BUILDER = fileURLToPath(new URL("./pglite-snapshot.ts", import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Global setup behind `createTestDatabase()` (`./pglite.ts`): builds the
 * schema snapshot every test database restores (`./pglite-snapshot.ts`) and
 * provides its path. It builds again before each watch rerun, which a schema
 * edit may have triggered. PGlite bundles PostgreSQL 18, so the schema's
 * `uuidv7()` PK default resolves against core, as on the
 * `pgvector/pgvector:pg18` image.
 */
export async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), "cogmo-pglite-"));
  const removeDir = () => rm(dir, { recursive: true, force: true });
  try {
    const snapshot = join(dir, "schema.tar");
    // One build at a time: reruns started through Vitest's API call the hook
    // without waiting for each other.
    let building: Promise<void> = Promise.resolve();
    const build = () => {
      const next = () => buildSnapshot(snapshot);
      building = building.then(next, next);
      return building;
    };
    await build();
    project.provide("pgliteSnapshot", snapshot);
    project.onTestsRerun(() =>
      build().catch((e: unknown) => {
        // A rejection here would end watch mode. An edit that breaks importing
        // the schema fails the rerun's tests as well; one that only
        // `pushSchema` rejects leaves this message as its sign.
        console.error(
          "Rebuilding the PGlite schema snapshot failed; tests restore the previous one.",
          e,
        );
      }),
    );
    return removeDir;
  } catch (e) {
    await removeDir();
    throw e;
  }
}

/**
 * Runs the builder in a fresh process. This process's module cache would hand
 * a rerun the schema as it was when the run started.
 */
async function buildSnapshot(path: string): Promise<void> {
  await promisify(execFile)(process.execPath, ["--import", "tsx", BUILDER, path], {
    cwd: PACKAGE_ROOT,
  });
}
