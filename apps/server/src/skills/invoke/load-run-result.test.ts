import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { createTestDatabase } from "../../test/pglite.js";
import { seedReturnedRun } from "../../test/skill-run-fixtures.js";
import { skillsRepoAt } from "../../test/skills-repo.js";
import type { SkillsRepo } from "../skill-files.js";
import { DrizzleSkillStore } from "../store/index.js";
import { skillRuns } from "../store/schema.js";
import { loadRunResult } from "./load-run-result.js";

const execFileP = promisify(execFile);

const MANIFEST = `---
name: rates
description: today's rates
tier: wasm
secrets:
  - rates_key
  - never_stored
inputs:
  type: object
  properties: {}
---
`;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let path: string;
let repo: SkillsRepo;
let sha: string;

/** Commit everything in the repo; returns the commit's sha. */
async function commit(): Promise<string> {
  const git = async (...args: string[]) =>
    (await execFileP("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", ...args]))
      .stdout;
  await git("add", "-A");
  await git("-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "c");
  return (await git("rev-parse", "HEAD")).trim();
}

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  path = await mkdtemp(join(tmpdir(), "run-result-"));
  await execFileP("git", ["init", "-q", "-b", "main", path]);
  repo = skillsRepoAt(path, await commit());
  await mkdir(join(path, "skills/rates"), { recursive: true });
  await writeFile(join(path, "skills/rates/SKILL.md"), MANIFEST);
  await writeFile(join(path, "skills/rates/skill.py"), "body\n");
  sha = await commit();
});

afterAll(async () => {
  await close();
  await rm(path, { recursive: true, force: true });
});

describe("loadRunResult", () => {
  it("renders the output for whom it ran, the skill's stored secrets masked", async () => {
    const { userId, profileId } = await seedConversation(tx);
    const { runId } = await seedReturnedRun(tx, {
      userId,
      profileId,
      output: { rate: "EUR 1.09", source: "https://rates.example/?key=PLANTED-key-1" },
    });
    await db.update(skillRuns).set({ gitSha: sha });
    const secretsStore = mock<SecretsStore>();
    secretsStore.getSecret.mockImplementation(async (_tx, name) =>
      name === "rates_key" ? "PLANTED-key-1" : undefined,
    );

    const result = await loadRunResult(
      { store: new DrizzleSkillStore(), runInTx: tx, skillsRepo: repo, secretsStore },
      runId,
    );

    expect(result).toMatchObject({ skillName: "rates", userId, profileId });
    expect(result.text).toContain("rate: EUR 1.09\nsource: https://rates.example/");
    expect(result.text).not.toContain("PLANTED");
  });
});
