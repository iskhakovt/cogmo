import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { err, ok, type Result } from "neverthrow";
import { INSTALL_CANNOT_PASS, INSTALL_UNAVAILABLE } from "../agent/coding/install-command.js";
import { runGitIn } from "./git-ops.js";
import { SKILL_FILES, SKILLS_DIR } from "./skill-files.js";

/**
 * Where every release lists the toolchain's root entries, one name per line
 * (design/skills-deploy.md → The skills repo toolchain).
 */
const TOOLCHAIN_PATHS_FILE = ".cogmo/paths";

/** The toolchain directory whose `cogmo_ctx/` joins from `packages/skills-runtime/src/`. */
const COGMO_DIR = ".cogmo";

/** The checks on a changed skill, `.cogmo/verify` under the toolchain's dev group. */
export const SKILLS_CHECK_COMMAND = "uv run --locked --group dev .cogmo/verify";

/**
 * uv's cache and Python in the directory the stage session fills and the suite
 * session, which has no network, reads. A managed Python alone, so both run the
 * release the pinned uv picks, whatever Python the task image has. Copied, not
 * hard-linked, since the cache and the tree are separate mounts: uv warns of each
 * failed link in the output a fix pass reads.
 */
const VERIFY_UV_ENV =
  'export UV_CACHE_DIR="$COGMO_VERIFY_CACHE/uv" UV_PYTHON_INSTALL_DIR="$COGMO_VERIFY_CACHE/python" UV_PYTHON_PREFERENCE=only-managed UV_LINK_MODE=copy';

/**
 * The skills repo's `verify_command`: {@link SKILLS_CHECK_COMMAND} on what
 * {@link SKILLS_INSTALL_COMMAND} fetched. Cogmo owns both and writes them to
 * the repo's row at each boot.
 */
export const SKILLS_VERIFY_COMMAND = `${VERIFY_UV_ENV} UV_OFFLINE=1; ${SKILLS_CHECK_COMMAND}`;

/**
 * How long the install command's `uv` calls may run, from its start. It leaves
 * the index check that follows a stopped one its 30 seconds within `stageTree`'s
 * ten-minute cap, whose expiry would read as the author's failure.
 */
const INSTALL_FETCH_SECONDS = 9 * 60;

/** The toolchain's own locked environment, which every command of the step runs in. */
const TOOLCHAIN_PYTHON = "uv run --locked --group dev --group prepare python -I";

/**
 * The skills repo's `verify_install_command` (design/coding-delegation.md → A
 * repo whose author runs no code): runs the base commit's `.cogmo/prepare` on
 * the worktree it starts in, from a copy of the base's toolchain outside it, so
 * nothing the branch holds is run or read as configuration. A base with no
 * `.cogmo/prepare` exits 78, since no change to the branch can add one. Its
 * environment is built first, for an empty script: all that reads is Cogmo's,
 * so a failure there is the index's or the release's, and exits 75. `timeout`
 * runs it in the foreground, in the exec's process group, which a cancel signals.
 */
export const SKILLS_INSTALL_COMMAND = [
  "set -euo pipefail",
  // A login shell's `exit` runs `~/.bash_logout` first, and under `set -e` a
  // command failing there, as Debian's does with no console, exits 1 instead.
  `quit() { exec sh -c "exit $1"; }`,
  `base="\${COGMO_VERIFY_BASE:-}"`,
  `if [ -z "$base" ] || ! git cat-file -e "$base:.cogmo/prepare"; then echo "the base commit has no .cogmo/prepare" >&2; quit ${INSTALL_CANNOT_PASS}; fi`,
  "worktree=$PWD",
  "toolchain=$(mktemp -d)",
  'git archive --format=tar "$base" .cogmo pyproject.toml uv.lock | tar -x -C "$toolchain"',
  'cd "$toolchain"',
  VERIFY_UV_ENV,
  `export COGMO_INSTALL_DEADLINE=$(( $(date +%s) + ${INSTALL_FETCH_SECONDS} ))`,
  `if ! timeout --foreground --kill-after=5 ${INSTALL_FETCH_SECONDS} ${TOOLCHAIN_PYTHON} -c ""; then echo "the toolchain could not be fetched" >&2; quit ${INSTALL_UNAVAILABLE}; fi`,
  `exec ${TOOLCHAIN_PYTHON} .cogmo/prepare "$worktree"`,
].join("\n");

/**
 * What `.cogmo/prepare` imports, pinned by hand and followed by `uv lock` in
 * `packages/skills-runtime/toolchain/`. Also the package whose install tells an index
 * that does not answer from a dependency it refuses.
 */
export const PYYAML_VERSION = "6.0.5";

type ToolchainFileMode = "100644" | "100755";

/** A file or directory of the toolchain, as the toolchain commit writes it. */
export type ToolchainEntry =
  | { kind: "file"; name: string; mode: ToolchainFileMode; content: Uint8Array }
  | { kind: "tree"; name: string; entries: readonly ToolchainEntry[] };

/** A release's toolchain: the root entries its `.cogmo/paths` lists, and the version its commit names. */
export interface ReleaseToolchain {
  version: string;
  entries: readonly ToolchainEntry[];
}

/** A `.cogmo/paths` line naming an entry the toolchain may not own. */
export interface RefusedToolchainEntry {
  kind: "refused_entry";
  entry: string;
}

/** Names the toolchain may never own, so its commit never removes them. */
const UNOWNABLE: ReadonlySet<string> = new Set([SKILLS_DIR, ...SKILL_FILES, ".", "..", ".git"]);

/**
 * The entries a `.cogmo/paths` lists, blank lines skipped. Errs with the first
 * that is not a single path segment, or that names `skills`, a skill file,
 * `.`, `..` or `.git`: the toolchain commit removes the entries a list names
 * that the release's does not, so such a list would delete skills or reach
 * outside the repo root.
 */
function parseToolchainPaths(text: string): Result<readonly string[], RefusedToolchainEntry> {
  const names = text.split("\n").filter((line) => line.length > 0);
  const refused = names.find(
    (name) => name.includes("/") || name.includes("\0") || UNOWNABLE.has(name),
  );
  return refused === undefined ? ok(names) : err({ kind: "refused_entry", entry: refused });
}

/** The entries `sha`'s `.cogmo/paths` lists: none when it has no such file. */
export async function toolchainPathsAt(
  repoPath: string,
  sha: string,
): Promise<Result<readonly string[], RefusedToolchainEntry>> {
  const listing = await runGitIn(repoPath, [
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    sha,
    "--",
    TOOLCHAIN_PATHS_FILE,
  ]);
  const [, type, objectId] = (listing.split("\t")[0] ?? "").split(" ");
  if (type !== "blob" || objectId === undefined) return ok([]);
  return parseToolchainPaths(await runGitIn(repoPath, ["cat-file", "blob", objectId]));
}

/** What Python writes beside the toolchain's sources, which git ignores there. */
const UNTRACKED = /^__pycache__$|\.py[co]$/;

/**
 * The release's toolchain from `runtimeDir`, its `packages/skills-runtime/`
 * ({@link findSkillsRuntimeDir}): the entries `toolchain/.cogmo/paths` lists,
 * read from `toolchain/`, with `src/cogmo_ctx/` joined into `.cogmo/` as
 * `cogmo_ctx/`. The bytes and the executable bit are the files' own, so a boot
 * from the source tree and one from the server image compare the same. Throws
 * when the files are missing, the list is refused or an entry is neither a
 * file nor a directory: the release itself is broken.
 */
export async function loadReleaseToolchain(
  runtimeDir: string,
  version: string,
): Promise<ReleaseToolchain> {
  const toolchainDir = join(runtimeDir, "toolchain");
  const listed = parseToolchainPaths(
    await readFile(join(toolchainDir, TOOLCHAIN_PATHS_FILE), "utf8"),
  );
  if (listed.isErr()) {
    throw new Error(`the release's ${TOOLCHAIN_PATHS_FILE} lists '${listed.error.entry}'`);
  }
  const entries = await Promise.all(
    listed.value.map(async (name): Promise<ToolchainEntry> => {
      if (name !== COGMO_DIR) return readEntry(join(toolchainDir, name), name);
      const cogmoCtx: ToolchainEntry = {
        kind: "tree",
        name: "cogmo_ctx",
        entries: await readTree(join(runtimeDir, "src", "cogmo_ctx")),
      };
      return {
        kind: "tree",
        name,
        entries: [...(await readTree(join(toolchainDir, name))), cogmoCtx],
      };
    }),
  );
  return { version, entries };
}

/**
 * The release's `packages/skills-runtime/`, found from `moduleUrl`, a composition root's
 * `import.meta.url`: the nearest ancestor of its directory holding a
 * toolchain. In the source tree that is the repo root; in the server image,
 * whose bundle sits in `/app/dist/`, it is `/app`. Throws when there is none.
 */
export function findSkillsRuntimeDir(moduleUrl: string): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (;;) {
    const candidate = join(dir, "packages", "skills-runtime");
    if (existsSync(join(candidate, "toolchain", TOOLCHAIN_PATHS_FILE))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(
        `the release's toolchain is missing: no packages/skills-runtime/toolchain/ above ${fileURLToPath(moduleUrl)}`,
      );
    }
    dir = parent;
  }
}

async function readEntry(path: string, name: string): Promise<ToolchainEntry> {
  const stats = await lstat(path);
  if (stats.isDirectory()) return { kind: "tree", name, entries: await readTree(path) };
  if (stats.isFile()) {
    return {
      kind: "file",
      name,
      mode: (stats.mode & 0o111) === 0 ? "100644" : "100755",
      content: await readFile(path),
    };
  }
  throw new Error(`the release's toolchain holds ${path}, which is neither a file nor a directory`);
}

async function readTree(dir: string): Promise<ToolchainEntry[]> {
  const names = (await readdir(dir)).filter((name) => !UNTRACKED.test(name)).sort();
  return Promise.all(names.map((name) => readEntry(join(dir, name), name)));
}
