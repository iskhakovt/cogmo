import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { match } from "ts-pattern";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertKind, expectDefined } from "../test/assertions.js";
import { repoRoot } from "../test/repo-root.js";
import {
  findSkillsRuntimeDir,
  loadReleaseToolchain,
  SKILLS_INSTALL_COMMAND,
  type ToolchainEntry,
  toolchainPathsAt,
} from "./toolchain.js";

const execFileP = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileP("git", ["-C", cwd, ...args])).stdout.trim();
}

describe("toolchainPathsAt", () => {
  let work: string;

  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "toolchain-paths-"));
    await execFileP("git", ["init", "-q", "-b", "main", work]);
    await git(work, "config", "user.email", "t@t");
    await git(work, "config", "user.name", "t");
    await git(work, "config", "commit.gpgsign", "false");
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  async function commit(files: Record<string, string>): Promise<string> {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), content);
    }
    await git(work, "add", "-A");
    await git(work, "commit", "-q", "--allow-empty", "-m", "c");
    return git(work, "rev-parse", "HEAD");
  }

  it("lists nothing for a commit without the file", async () => {
    const sha = await commit({ "README.md": "x\n" });
    expect((await toolchainPathsAt(work, sha))._unsafeUnwrap()).toEqual([]);
  });

  it("lists nothing when the path is a directory", async () => {
    const sha = await commit({ ".cogmo/paths/inner": "skills\n" });
    expect((await toolchainPathsAt(work, sha))._unsafeUnwrap()).toEqual([]);
  });

  it("reads one entry per line, skipping blank lines", async () => {
    const sha = await commit({
      ".cogmo/paths": "pyproject.toml\nuv.lock\n\nCLAUDE.md\n.gitignore\n.cogmo\n",
    });
    expect((await toolchainPathsAt(work, sha))._unsafeUnwrap()).toEqual([
      "pyproject.toml",
      "uv.lock",
      "CLAUDE.md",
      ".gitignore",
      ".cogmo",
    ]);
  });

  it.each([
    "skills",
    "SKILL.md",
    "skill.py",
    "requirements.lock",
    "test_skill.py",
    ".",
    "..",
    ".git",
    "a/b",
    "skills/echo",
    "/etc",
    "nul\0byte",
  ])("refuses a list naming %j, naming it", async (entry) => {
    const sha = await commit({ ".cogmo/paths": `pyproject.toml\n${entry}\n.cogmo\n` });
    expect((await toolchainPathsAt(work, sha))._unsafeUnwrapErr()).toEqual({
      kind: "refused_entry",
      entry,
    });
  });
});

/** Every file under `entries`, by path, with its mode. */
function filesOf(entries: readonly ToolchainEntry[], prefix: string): Map<string, string> {
  return new Map(
    entries.flatMap((entry): [string, string][] =>
      match(entry)
        .with({ kind: "tree" }, (tree) => [...filesOf(tree.entries, `${prefix}${tree.name}/`)])
        .with({ kind: "file" }, (file): [string, string][] => [
          [`${prefix}${file.name}`, file.mode],
        ])
        .exhaustive(),
    ),
  );
}

/** The source tree's `packages/skills-runtime/`, found as a composition root finds it. */
const runtimeDir = () => findSkillsRuntimeDir(import.meta.url);

describe("findSkillsRuntimeDir", () => {
  it("finds the source tree's packages/skills-runtime/ above a module", () => {
    expect(runtimeDir()).toBe(join(repoRoot(), "packages", "skills-runtime"));
  });

  it("throws, naming the module, when no ancestor holds a toolchain", async () => {
    const lone = await mkdtemp(join(tmpdir(), "toolchain-none-"));
    try {
      const moduleUrl = pathToFileURL(join(lone, "dist", "main.js")).href;
      expect(() => findSkillsRuntimeDir(moduleUrl)).toThrow(
        `no packages/skills-runtime/toolchain/ above ${join(lone, "dist", "main.js")}`,
      );
    } finally {
      await rm(lone, { recursive: true, force: true });
    }
  });
});

describe("loadReleaseToolchain", () => {
  let fake: string;

  beforeEach(async () => {
    fake = await mkdtemp(join(tmpdir(), "toolchain-release-"));
    await mkdir(join(fake, "toolchain", ".cogmo"), { recursive: true });
    await mkdir(join(fake, "src", "cogmo_ctx"), { recursive: true });
    await writeFile(join(fake, "src", "cogmo_ctx", "__init__.py"), "");
  });

  afterEach(async () => {
    await rm(fake, { recursive: true, force: true });
  });

  it("throws when the release's own list names an entry the toolchain may not own", async () => {
    await writeFile(join(fake, "toolchain", ".cogmo", "paths"), "pyproject.toml\nskills\n.cogmo\n");

    await expect(loadReleaseToolchain(fake, "1")).rejects.toThrow(
      "the release's .cogmo/paths lists 'skills'",
    );
  });

  it("throws when a listed entry is neither a file nor a directory", async () => {
    await writeFile(join(fake, "toolchain", ".cogmo", "paths"), "CLAUDE.md\n.cogmo\n");
    await symlink("elsewhere.md", join(fake, "toolchain", "CLAUDE.md"));

    await expect(loadReleaseToolchain(fake, "1")).rejects.toThrow(
      `${join(fake, "toolchain", "CLAUDE.md")}, which is neither a file nor a directory`,
    );
  });

  it("reads a listed entry's bytes and executable bit", async () => {
    await writeFile(join(fake, "toolchain", ".cogmo", "paths"), "run.sh\n.cogmo\n");
    await writeFile(join(fake, "toolchain", "run.sh"), "#!/bin/sh\n");
    await chmod(join(fake, "toolchain", "run.sh"), 0o755);

    const release = await loadReleaseToolchain(fake, "1");

    expect(filesOf(release.entries, "")).toEqual(
      new Map([
        ["run.sh", "100755"],
        [".cogmo/paths", "100644"],
        [".cogmo/cogmo_ctx/__init__.py", "100644"],
      ]),
    );
  });

  it("yields the five root entries the release lists, under the version given", async () => {
    const release = await loadReleaseToolchain(runtimeDir(), "1.2.3");

    expect(release.version).toBe("1.2.3");
    expect(release.entries.map((entry) => [entry.name, entry.kind])).toEqual([
      ["pyproject.toml", "file"],
      ["uv.lock", "file"],
      ["CLAUDE.md", "file"],
      [".gitignore", "file"],
      [".cogmo", "tree"],
    ]);
  });

  it("joins cogmo_ctx into .cogmo/ with the files git tracks, verify executable", async () => {
    const root = repoRoot();
    const release = await loadReleaseToolchain(runtimeDir(), "dev");
    const files = filesOf(release.entries, "");
    // What git would track: tracked, or untracked and not ignored.
    const tracked = async (dir: string) =>
      (
        await git(
          root,
          "ls-files",
          "--cached",
          "--others",
          "--exclude-standard",
          "--deduplicate",
          "--",
          dir,
        )
      )
        .split("\n")
        .filter((path) => path.length > 0)
        .map((path) => path.slice(dir.length));
    const expected = [
      ...(await tracked("packages/skills-runtime/toolchain/")),
      ...(await tracked("packages/skills-runtime/src/cogmo_ctx/")).map(
        (path) => `.cogmo/cogmo_ctx/${path}`,
      ),
    ];

    expect([...files.keys()].sort()).toEqual(expected.sort());
    expect(files.get(".cogmo/verify")).toBe("100755");
    expect(files.get(".cogmo/paths")).toBe("100644");
    const verify = (await stat(join(root, "packages/skills-runtime/toolchain/.cogmo/verify"))).mode;
    expect(verify & 0o111).not.toBe(0);
  });

  it("carries each file's bytes", async () => {
    const release = await loadReleaseToolchain(runtimeDir(), "dev");
    const cogmo = release.entries.find((entry) => entry.name === ".cogmo");
    assertKind(cogmo, "tree");
    const ctx = cogmo.entries.find((entry) => entry.name === "cogmo_ctx");
    assertKind(ctx, "tree");
    const init = expectDefined(
      ctx.entries.find((entry) => entry.name === "__init__.py"),
      "cogmo_ctx/__init__.py",
    );
    assertKind(init, "file");

    expect(Buffer.from(init.content)).toEqual(
      await readFile(join(repoRoot(), "packages/skills-runtime/src/cogmo_ctx/__init__.py")),
    );
  });
});

describe("SKILLS_INSTALL_COMMAND", () => {
  let work: string;
  let worktree: string;

  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), "skills-install-"));
    worktree = join(work, "worktree");
    await execFileP("git", ["init", "-q", "-b", "main", worktree]);
    for (const [key, value] of [
      ["user.email", "t@t"],
      ["user.name", "t"],
      ["commit.gpgsign", "false"],
    ] as const) {
      await git(worktree, "config", key, value);
    }
    // Stands in for uv: prints where it runs, with what, and the script it would run.
    await mkdir(join(work, "bin"));
    await writeFile(
      join(work, "bin", "uv"),
      '#!/bin/sh\necho "cwd=$PWD"; echo "args=$*"; echo "cache=$UV_CACHE_DIR python=$UV_PYTHON_INSTALL_DIR $UV_PYTHON_PREFERENCE"; cat .cogmo/prepare pyproject.toml\n',
    );
    await chmod(join(work, "bin", "uv"), 0o755);
    // A login shell's files, the logout as Debian's ends with no console.
    await writeFile(join(work, ".bash_profile"), `PATH="${join(work, "bin")}:$PATH"\n`);
    await writeFile(join(work, ".bash_logout"), "false\n");
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  async function commitAll(files: Record<string, string>): Promise<string> {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(worktree, path)), { recursive: true });
      await writeFile(join(worktree, path), content);
    }
    await git(worktree, "add", "-A");
    await git(worktree, "commit", "-q", "-m", "c");
    return git(worktree, "rev-parse", "HEAD");
  }

  const options = (base: string | undefined) => ({
    cwd: worktree,
    env: {
      ...process.env,
      HOME: work,
      TMPDIR: work,
      COGMO_VERIFY_CACHE: "/cache",
      ...(base !== undefined && { COGMO_VERIFY_BASE: base }),
    },
  });
  const install = (base: string | undefined, command = SKILLS_INSTALL_COMMAND) =>
    execFileP("bash", ["-lc", command], options(base));

  it("runs the base commit's script on the worktree, from a directory outside it", async () => {
    const base = await commitAll({
      ".cogmo/prepare": "base script\n",
      "pyproject.toml": "base project\n",
      "uv.lock": "",
    });
    await commitAll({
      ".cogmo/prepare": "planted script\n",
      "pyproject.toml": "planted project\n",
    });

    const { stdout } = await install(base);

    expect(stdout).toContain("base script\nbase project\n");
    expect(stdout).not.toContain("planted");
    const cwd = /^cwd=(.*)$/m.exec(stdout)?.[1] ?? "";
    expect(cwd.startsWith(work)).toBe(true);
    expect(cwd.startsWith(worktree)).toBe(false);
    expect(stdout).toContain(`python -I .cogmo/prepare ${worktree}`);
    expect(stdout).toContain("cache=/cache/uv python=/cache/python only-managed");
  });

  /** A base commit with the toolchain's files, and `uv` as `script`. */
  async function withUv(script: string): Promise<string> {
    await writeFile(join(work, "bin", "uv"), `#!/bin/sh\n${script}\n`);
    return commitAll({ ".cogmo/prepare": "", "pyproject.toml": "", "uv.lock": "" });
  }

  /** The launcher's cap on the fetches, as the command spells it. */
  const CAP = "540";

  it("runs the script with nine minutes from its start, once an empty one ran", async () => {
    const base = await withUv('echo "$* until $COGMO_INSTALL_DEADLINE"');
    const before = Math.floor(Date.now() / 1000);

    const lines = (await install(base)).stdout.trim().split("\n");

    expect(lines).toEqual([
      expect.stringMatching(/^run --locked --group dev --group prepare python -I -c {2}until \d+$/),
      expect.stringContaining(`python -I .cogmo/prepare ${worktree} until `),
    ]);
    const deadline = Number(lines[1]?.split(" ").at(-1));
    expect(deadline).toBeGreaterThanOrEqual(before + 540);
    expect(deadline).toBeLessThan(before + 600);
  });

  it("exits 75 when the toolchain cannot be fetched, running no script", async () => {
    const base = await withUv('echo "$*"; echo "dns error" >&2; exit 2');

    await expect(install(base)).rejects.toMatchObject({
      code: 75,
      stdout: expect.not.stringContaining(".cogmo/prepare"),
      stderr: expect.stringMatching(/dns error\nthe toolchain could not be fetched/),
    });
  });

  it("exits 75 when the toolchain's fetch hangs", async () => {
    const base = await withUv("exec sleep 60");
    expect(SKILLS_INSTALL_COMMAND).toContain(`timeout --foreground --kill-after=5 ${CAP} uv`);

    await expect(
      install(base, SKILLS_INSTALL_COMMAND.replace(`=5 ${CAP} uv`, "=5 1 uv")),
    ).rejects.toMatchObject({ code: 75 });
  });

  it("ends the toolchain's fetch with the command's process group", async () => {
    // The fetch holds the pipe open, so `close` comes only once it is gone.
    const base = await withUv("echo fetching; exec sleep 60");
    const command = spawn("bash", ["-lc", SKILLS_INSTALL_COMMAND], {
      ...options(base),
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    await once(command.stdout, "data");
    const closed = once(command, "close").then(() => "ended");

    process.kill(-expectDefined(command.pid, "the command's pid"), "SIGKILL");

    expect(await Promise.race([closed, sleep(5_000, "still running", { ref: false })])).toBe(
      "ended",
    );
  });

  it.each([1, 75])("exits %i when the script does", async (code) => {
    const base = await withUv(`case "$*" in *prepare\\ /*) exit ${code};; esac`);

    await expect(install(base)).rejects.toMatchObject({ code });
  });

  it.each([
    { why: "the base commit has no script", named: true },
    { why: "no base is named", named: false },
  ])("exits 78 when $why", async ({ named }) => {
    const base = await commitAll({ "README.md": "x" });

    await expect(install(named ? base : undefined)).rejects.toMatchObject({
      code: 78,
      stderr: expect.stringContaining("the base commit has no .cogmo/prepare"),
    });
  });
});
