import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "remeda";
import { assertOwnPrivateDir } from "./private-dir.js";

/**
 * Bundle a child process from source into a temporary directory named by the
 * bundle's digest, so test files and dev restarts share one copy per version
 * of the sources rather than leave one behind each. The first process to
 * publish a digest wins; a later one drops its own build and uses the
 * winner's only if it is this user's private directory, since anyone can
 * create a name in the shared temporary directory first. Returns the
 * directory.
 */
export async function bundleFromSource(
  name: string,
  build: (outDir: string) => Promise<void>,
): Promise<string> {
  const root = await realpath(tmpdir());
  const buildDir = await mkdtemp(join(root, `${name}-build-`));
  try {
    await build(buildDir);
  } catch (e) {
    await rm(buildDir, { recursive: true, force: true });
    throw e;
  }
  const files = (await readdir(buildDir)).sort();
  const contents = await Promise.all(files.map((f) => readFile(join(buildDir, f))));
  const digest = R.reduce(
    R.zip(files, contents),
    (hash, [file, content]) => hash.update(file).update(content),
    createHash("sha256"),
  ).digest("hex");
  const outDir = join(root, `${name}-${digest.slice(0, 16)}`);
  try {
    await rename(buildDir, outDir);
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    if (code !== "EEXIST" && code !== "ENOTEMPTY") throw e;
    await rm(buildDir, { recursive: true, force: true });
    await assertOwnPrivateDir(outDir);
  }
  return outDir;
}
