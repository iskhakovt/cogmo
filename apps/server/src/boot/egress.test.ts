import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SkillsRepo } from "../skills/skill-files.js";
import { BootCheckError } from "./checks.js";
import { createSkillEgress } from "./egress.js";
import type { CoreDeps } from "./stages.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "egress-"));
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const create = (at: string | undefined) =>
  createSkillEgress(mock<CoreDeps>(), mock<SkillsRepo>(), at);

describe("createSkillEgress", () => {
  it("has no proxy without a directory", async () => {
    expect(await create(undefined)).toBeNull();
  });

  it("creates the directory for a client, and binds nothing in it", async () => {
    const egress = await create(join(dir, "own"));

    expect(await egress?.run.healthy()).toBe(false);
    expect(await readdir(join(dir, "own"))).toEqual([]);
  });

  it("fails the boot on a directory others can enter, naming the setting", async () => {
    await chmod(dir, 0o755);
    const refused = await create(dir).catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(BootCheckError);
    expect(String(refused)).toMatch(/COGMO_SKILLS_EGRESS_DIR .* mode 755, not 700/);
  });
});
