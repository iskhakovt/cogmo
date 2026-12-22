import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { err, ok } from "neverthrow";
import { afterEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { skillsRepoAt } from "../../test/skills-repo.js";
import type { SkillRow, SkillStore, SkillTier } from "../store/index.js";
import { checkSkillsEgress } from "./check-skills-egress.js";

const execFileP = promisify(execFile);
const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "skills-egress-check-"));
  roots.push(dir);
  return dir;
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const identity = ["-c", "user.email=t@cogmo.dev", "-c", "user.name=t"];
  const { stdout } = await execFileP("git", [
    "-C",
    repo,
    ...identity,
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  return stdout.trim();
}

/** Commit skill `name` with `body` and a network block; returns the commit's sha. */
async function commitSkill(repo: string, name: string, body: string): Promise<string> {
  const dir = join(repo, "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: a container skill\ntier: container\ninputs:\n  type: object\n  properties: {}\nnetwork:\n  allow: [api.example.com]\n---\n`,
  );
  await writeFile(join(dir, "skill.py"), body);
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "c");
  return git(repo, "rev-parse", "HEAD");
}

function storeOf(rows: ReadonlyArray<{ name: string; gitSha: string; tier: SkillTier }>) {
  const store = mock<SkillStore>();
  store.listEnabledSkills.mockResolvedValue(rows.map((row) => mock<SkillRow>(row)));
  return store;
}

describe("checkSkillsEgress", () => {
  it("reads each container-tier skill at its deployed commit", async () => {
    const path = await newDir();
    await git(path, "init", "-q", "-b", "main");
    await git(path, "commit", "-q", "--allow-empty", "-m", "layout");
    const layout = await git(path, "rev-parse", "HEAD");
    const deployed = await commitSkill(path, "mail", "import smtplib\n");
    const latest = await commitSkill(path, "mail", "x = 1\n");
    const store = storeOf([
      { name: "mail", gitSha: deployed, tier: "container" },
      { name: "gone", gitSha: latest, tier: "container" },
      { name: "wasm", gitSha: latest, tier: "wasm" },
    ]);

    const checked = await checkSkillsEgress({
      runInTx: fakeRunInTx,
      store,
      repo: skillsRepoAt(path, layout),
    });

    expect(checked._unsafeUnwrap()).toEqual([
      {
        name: "mail",
        findings: ok([expect.objectContaining({ kind: "client", target: "smtplib", line: 1 })]),
      },
      { name: "gone", findings: err({ kind: "missing_file", file: "SKILL.md" }) },
    ]);
  });

  it("errs when the skills repo is not there", async () => {
    const path = join(await newDir(), "absent");
    const store = storeOf([{ name: "mail", gitSha: "abc", tier: "container" }]);

    const checked = await checkSkillsEgress({
      runInTx: fakeRunInTx,
      store,
      repo: skillsRepoAt(path, "abc"),
    });

    expect(checked).toEqual(err({ kind: "repo_not_found", path }));
  });
});
