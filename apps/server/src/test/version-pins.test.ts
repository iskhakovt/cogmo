import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./repo-root.js";

/**
 * The skills image's Python minor. Pins that bake resolves are held to it by
 * `docker-bake.integration.test.ts`.
 */

describe("the skills runtime's Python minor", () => {
  // `.python-version` is the minor CI's skills-runtime job tests; the skills
  // image's FROM is the one it runs. A Dependabot bump of the FROM alone fails
  // here rather than only in the image build.
  it("is a bare minor in .python-version that every python FROM in the skills image runs", () => {
    const minor = readFileSync(
      join(repoRoot(), "packages/skills-runtime/.python-version"),
      "utf8",
    ).trim();
    const dockerfile = readFileSync(join(repoRoot(), "images/skills/Dockerfile"), "utf8");
    const pythonFroms = dockerfile.split("\n").filter((line) => /^from\s.*\bpython:/i.test(line));
    // A python FROM the pattern can't read (a variable tag, a bare major) fails
    // the parse rather than dropping out of the check.
    const fromMinors = pythonFroms.map(
      (line) => line.match(/^FROM\s+(?:--\S+\s+)*(?:\S*\/)?python:(\d+\.\d+)\b/i)?.[1],
    );

    expect(minor).toMatch(/^\d+\.\d+$/);
    expect(pythonFroms.length).toBeGreaterThan(0);
    expect(fromMinors.filter((m) => m !== minor)).toEqual([]);
  });
});
