import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The production image copies `src/` without its test directories or
 * `*.test.ts` (`images/cogmo/Dockerfile.dockerignore`), and `pnpm build`
 * typechecks what it copied. A source file that imports from a test directory
 * therefore compiles here and fails the image build, which PR CI doesn't run.
 */
const SRC = resolve(import.meta.dirname, "..");
/** The directories that ignore file leaves out of the image. */
const TEST_DIRS = [join(SRC, "test"), join(SRC, "temporal", "test")];

function inTestDir(path: string): boolean {
  return TEST_DIRS.some((dir) => path === dir || path.startsWith(dir + sep));
}
const RELATIVE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

function shippedSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return inTestDir(path) ? [] : shippedSources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function importsIntoTestDir(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(RELATIVE_SPECIFIER)].flatMap((match) => {
    const specifier = match[1];
    if (specifier === undefined) return [];
    return inTestDir(resolve(dirname(file), specifier)) ? [specifier] : [];
  });
}

describe("production build boundary", () => {
  it("ships no source file that imports from a test directory", () => {
    const offenders = shippedSources(SRC).flatMap((file) =>
      importsIntoTestDir(file).map((specifier) => `${relative(SRC, file)} → ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it("leaves out of the image every directory it treats as a test directory", () => {
    const ignored = readFileSync(
      join(SRC, "../../../images/cogmo/Dockerfile.dockerignore"),
      "utf8",
    ).split("\n");
    const missing = TEST_DIRS.map((dir) => `apps/server/${relative(join(SRC, ".."), dir)}/`).filter(
      (line) => !ignored.includes(line),
    );
    expect(missing).toEqual([]);
  });
});
