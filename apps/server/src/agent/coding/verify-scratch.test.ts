import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recreateVerifyScratch, removeVerifyScratch, verifyScratchFor } from "./verify-scratch.js";

let root: string;
let worktree: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cogmo-verify-scratch-"));
  worktree = join(root, "wt");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the verify scratch directory", () => {
  it("is created empty beside the worktree, whatever an earlier run left", async () => {
    mkdirSync(join(`${worktree}.verify`, "tree", ".git"), { recursive: true });
    writeFileSync(join(`${worktree}.verify`, "tree", "stale.ts"), "");

    const scratch = await recreateVerifyScratch(worktree);

    expect(scratch).toEqual(verifyScratchFor(worktree));
    expect(readdirSync(scratch.tree)).toEqual([]);
    expect(readdirSync(scratch.cache)).toEqual([]);
  });

  it("throws when it cannot be created, so no suite runs in a stale tree", async () => {
    writeFileSync(join(root, "file"), "");

    await expect(recreateVerifyScratch(join(root, "file", "wt"))).rejects.toThrow();
  });

  it("is removed without following a link the task left in it", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "kept");
    const { tree } = await recreateVerifyScratch(worktree);
    symlinkSync(outside, join(tree, "link"));

    await removeVerifyScratch(worktree);

    expect(existsSync(`${worktree}.verify`)).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("kept");
  });

  it("a removal that fails is swallowed, leaving the directory", async () => {
    const { tree } = await recreateVerifyScratch(worktree);
    writeFileSync(join(tree, "a.ts"), "");
    chmodSync(tree, 0o500);

    await expect(removeVerifyScratch(worktree)).resolves.toBeUndefined();

    chmodSync(tree, 0o700);
    expect(existsSync(join(tree, "a.ts"))).toBe(true);
  });

  it("removing what does not exist is a no-op", async () => {
    await expect(removeVerifyScratch(worktree)).resolves.toBeUndefined();
  });
});
