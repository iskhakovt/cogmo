/**
 * Whether everything in an ended task's clone is on its remote
 * (design/coding-delegation.md → Clean-up of ended tasks). It runs in one
 * salvage container, the clone mounted read-only.
 *
 * No git command here reads the clone's config or attributes. Two git
 * directories of Cogmo's borrow the clone's objects: `tree.git` holds copies
 * of its HEAD, refs and index, and `remote.git` only the refs fetched from the
 * remote in this run. So nothing the sandbox wrote runs beside the PAT, and
 * nothing it configured hides a difference. The PAT is mounted in the whole
 * container; only the fetch is told to use it.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import type { SandboxSession } from "../../sandbox/index.js";
import type { Aborted } from "./aborted.js";
import { COGMO_COMMIT_EMAIL, stagingCommit } from "./commit-push.js";
import {
  combine,
  type ExecCapture,
  GIT_LOCAL_TOTAL_MS,
  GIT_PUSH_TOTAL_MS,
  HARDENED_CONFIG_FLAGS,
  NO_AMBIENT_ENV,
  NO_USER_ATTRIBUTES,
  runSignalled,
  runSignalledGit,
} from "./container-git.js";
import type { LeftoverKeptReason } from "./types.js";

/**
 * Directories whose ignored contents are a tool's output, so losing them loses
 * nothing. The whole list: anything else that git ignores keeps the clone.
 */
export const BUILD_OUTPUT_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".next",
  "dist",
  "build",
  "target",
  "coverage",
]);

/** What a plain clone holds in `.git`. An LFS store, a lock, a merge or a rebase adds another entry. */
const PLAIN_GIT_ENTRIES: ReadonlySet<string> = new Set([
  "HEAD",
  // Empty, from the template of an older git.
  "branches",
  "config",
  "description",
  "hooks",
  "info",
  "objects",
  "refs",
  "logs",
  "index",
  "packed-refs",
  "ORIG_HEAD",
  "FETCH_HEAD",
  "COMMIT_EDITMSG",
]);

const REMOTE_REFS = "refs/cogmo/remote";
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SUBMODULE_MODE = "160000";

/** Past this many commits the remote lacks, or on the task's branch, the clone is kept unread. */
const MAX_COMMITS = 1_000;

/** Git's own fatal exit. Above it, a signal ended the command, by the memory limit say. */
const FATAL_EXIT = 128;

/** Hashing every file of a large repo. */
const STATUS_TOTAL_MS = 5 * 60 * 1000;

/**
 * Makes the two git directories. The clone's entries are copied without
 * following a link, and a borrowed store is named by its path alone.
 */
const SET_UP = `set -eu
clone=$1 scratch=$2
rm -rf "$scratch"
mkdir "$scratch"
for repo in tree remote; do
  git init --quiet --bare --template= "$scratch/$repo.git"
  mkdir -p "$scratch/$repo.git/objects/info"
  printf '%s\\n' "$clone/.git/objects" > "$scratch/$repo.git/objects/info/alternates"
done
rm -rf "$scratch/tree.git/refs"
cp -P "$clone/.git/HEAD" "$scratch/tree.git/HEAD"
cp -RP "$clone/.git/refs" "$scratch/tree.git/refs"
cp -P "$clone/.git/index" "$scratch/tree.git/index"
if [ -e "$clone/.git/packed-refs" ]; then cp -P "$clone/.git/packed-refs" "$scratch/tree.git/packed-refs"; fi
`;

/**
 * Prints, NUL-separated, whatever makes the clone more than a plain one: an
 * unusual entry in the parts the proof copies or doesn't read, and a second
 * repository anywhere in the tree.
 */
const FIND_ODDITIES = `set -eu
cd "$1"
test -d .git
test ! -L .git
find .git/HEAD .git/index .git/refs .git/logs ! -type f ! -type d -print0
for file in packed-refs ORIG_HEAD FETCH_HEAD COMMIT_EDITMSG; do
  find .git -maxdepth 1 -name "$file" ! -type f -print0
done
if [ -e .git/branches ]; then find .git/branches -mindepth 1 -print0; fi
find .git/refs -name '*.lock' -print0
find .git/hooks -mindepth 1 ! -name '*.sample' -print0
find .git/info -mindepth 1 ! -name exclude -print0
find . -mindepth 2 -name .git -print0
`;

/** The shas named by the reflogs of HEAD and of the clone's own refs, and by ORIG_HEAD. */
const READ_LOGGED = `set -eu
cd "$1/.git"
find logs -type f ! -path 'logs/refs/remotes/*' -exec cut -d ' ' -f 1,2 {} +
if [ -e ORIG_HEAD ]; then cat ORIG_HEAD; fi
`;

/** The shas the last fetch brought in. */
const READ_FETCHED = `set -eu
if [ -e "$1/.git/FETCH_HEAD" ]; then cut -f 1 "$1/.git/FETCH_HEAD"; fi
`;

/** The message git last had in hand: a commit that failed leaves its own here alone. */
const READ_LAST_MESSAGE = `set -eu
if [ -e "$1/.git/COMMIT_EDITMSG" ]; then cat "$1/.git/COMMIT_EDITMSG"; fi
`;

export interface ProveLeftoverParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** The clone inside the container, `/workspace`. */
  worktreeDir: string;
  /** A path in the container, outside the clone, for Cogmo's two git directories. */
  scratchDir: string;
  /** `coding_repos.remote_url`, fetched by URL. */
  remoteUrl: string;
  taskId: string;
  branch: string;
  /** The task's pull request, whose head holds its commits once the branch is deleted. */
  prNumber: number | null;
  /** Given to the fetch alone. */
  askpassEnv: Readonly<Record<string, string>>;
  signal: AbortSignal;
}

export type LeftoverProof =
  | { kind: "proven" }
  | { kind: "kept"; reason: LeftoverKeptReason }
  /** The remote or the container failed, or the activity was cancelled: nothing is known. */
  | { kind: "unavailable"; detail: string };

type Unproven = Exclude<LeftoverProof, { kind: "proven" }>;
type Step<T> = Promise<Result<T, Unproven>>;

const kept = (reason: LeftoverKeptReason): Unproven => ({ kind: "kept", reason });

/**
 * Proves it or names the first reason it can't. A command that fails, or that
 * writes a word to stderr, proves nothing; one that was killed says nothing. The files are read last, so the
 * caller deletes right after they were seen.
 */
export async function proveLeftover(params: ProveLeftoverParams): Promise<LeftoverProof> {
  const steps = [checkLayout, setUp, checkIndex, fetchRemote, checkTags, checkCommits, checkFiles];
  for (const step of steps) {
    const done = await step(params);
    if (done.isErr()) return done.error;
  }
  return { kind: "proven" };
}

const treeGit = (p: ProveLeftoverParams) => `${p.scratchDir}/tree.git`;
const remoteGit = (p: ProveLeftoverParams) => `${p.scratchDir}/remote.git`;

/** Local git over one of the two directories: its stdout, or `git_state`. */
async function local(
  p: ProveLeftoverParams,
  gitDir: string,
  args: ReadonlyArray<string>,
  opts: { env?: Readonly<Record<string, string>>; timeoutMs?: number } = {},
): Step<string> {
  const timeoutMs = opts.timeoutMs ?? GIT_LOCAL_TOTAL_MS;
  return clean(
    await runSignalledGit(
      p.container,
      [...HARDENED_CONFIG_FLAGS, ...NO_USER_ATTRIBUTES, `--git-dir=${gitDir}`, ...args],
      {
        workingDir: "/",
        env: { ...GIT_ENV, ...opts.env },
        timeoutMs,
        // A status prints nothing while it hashes, so only the total caps it.
        idleTimeoutMs: timeoutMs,
      },
      p.signal,
    ),
  );
}

const GIT_ENV = {
  ...NO_AMBIENT_ENV,
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
} as const;

async function shell(
  p: ProveLeftoverParams,
  script: string,
  args: ReadonlyArray<string>,
): Step<string> {
  return clean(
    await runSignalled(
      p.container,
      ["sh", "-c", script, "prove-leftover", ...args],
      {
        workingDir: "/",
        env: GIT_ENV,
        timeoutMs: STATUS_TOTAL_MS,
        idleTimeoutMs: STATUS_TOTAL_MS,
      },
      p.signal,
    ),
  );
}

function clean(ran: Result<ExecCapture, Aborted>): Result<string, Unproven> {
  if (ran.isErr()) return err({ kind: "unavailable", detail: "cancelled" });
  const { exitCode, stdout, stderr } = ran.value;
  if (exitCode === 0 && stderr === "") return ok(stdout);
  return exitCode > FATAL_EXIT
    ? err({ kind: "unavailable", detail: `a command was killed (exit ${exitCode})` })
    : err(kept("git_state"));
}

const fields = (out: string, separator: string) => out.split(separator).filter((s) => s !== "");

async function checkLayout(p: ProveLeftoverParams): Step<void> {
  const entries = await shell(p, 'cd "$1/.git" && find . -mindepth 1 -maxdepth 1 -print0', [
    p.worktreeDir,
  ]);
  if (entries.isErr()) return err(entries.error);
  const names = fields(entries.value, "\0").map((entry) => entry.slice("./".length));
  if (!names.every((name) => PLAIN_GIT_ENTRIES.has(name))) return err(kept("git_state"));
  const odd = await shell(p, FIND_ODDITIES, [p.worktreeDir]);
  return odd.andThen((found) => (found === "" ? ok() : err(kept("git_state"))));
}

/** It copies what `checkLayout` found in place, so a failure is the container's, such as a full disk. */
async function setUp(p: ProveLeftoverParams): Step<void> {
  return (await shell(p, SET_UP, [p.worktreeDir, p.scratchDir]))
    .map(() => undefined)
    .mapErr(() => ({ kind: "unavailable" as const, detail: "the git directories can't be made" }));
}

/** The staged state is HEAD's. A submodule keeps the clone: git looks at no file under one. */
async function checkIndex(p: ProveLeftoverParams): Step<void> {
  const staged = await local(p, treeGit(p), ["diff-index", "--cached", "--raw", "-z", "HEAD"]);
  if (staged.isErr()) return err(staged.error);
  if (staged.value !== "") return err(kept("staged"));
  const tree = await local(p, treeGit(p), ["ls-tree", "-r", "-z", "HEAD"]);
  return tree.andThen((listed) =>
    fields(listed, "\0").some((entry) => entry.startsWith(SUBMODULE_MODE))
      ? err(kept("git_state"))
      : ok(),
  );
}

/**
 * The remote's branches and tags, the task's WIP ref and its pull request's
 * head. The last two are patterns, since a fetch of a named ref the remote
 * lacks fails.
 */
async function fetchRemote(p: ProveLeftoverParams): Step<void> {
  const fetched = await runSignalledGit(
    p.container,
    [
      ...HARDENED_CONFIG_FLAGS,
      // Else the fetch runs a git in the clone, under its config, to list the refs of the store it borrows.
      ...["-c", "core.alternateRefsCommand=true"],
      `--git-dir=${remoteGit(p)}`,
      ...["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules"],
      p.remoteUrl,
      `+refs/heads/*:${REMOTE_REFS}/heads/*`,
      `+refs/tags/*:${REMOTE_REFS}/tags/*`,
      `+refs/cogmo-wip/${p.taskId}*:${REMOTE_REFS}/wip/${p.taskId}*`,
      ...(p.prNumber === null
        ? []
        : [`+refs/pull/${p.prNumber}/h*:${REMOTE_REFS}/pull/${p.prNumber}/h*`]),
    ],
    {
      workingDir: "/",
      env: { ...GIT_ENV, ...p.askpassEnv },
      timeoutMs: GIT_PUSH_TOTAL_MS,
      idleTimeoutMs: GIT_PUSH_TOTAL_MS,
    },
    p.signal,
  );
  if (fetched.isErr()) return err({ kind: "unavailable", detail: "cancelled" });
  return fetched.value.exitCode === 0
    ? ok()
    : err({ kind: "unavailable", detail: combine(fetched.value) });
}

interface Ref {
  type: string;
  sha: string;
  name: string;
}

async function refsOf(p: ProveLeftoverParams, gitDir: string): Step<ReadonlyArray<Ref>> {
  const listed = await local(p, gitDir, [
    "for-each-ref",
    "--format=%(objecttype) %(objectname) %(refname)",
  ]);
  return listed.map((out) =>
    fields(out, "\n").map((line) => {
      const [type = "", sha = "", name = ""] = line.split(" ");
      return { type, sha, name };
    }),
  );
}

/** The clone's remote-tracking refs record what a clone or a fetch brought in; the others are its own. */
const isTracking = ({ name }: Ref) => name.startsWith("refs/remotes/");

async function ownRefs(p: ProveLeftoverParams): Step<ReadonlyArray<Ref>> {
  return (await refsOf(p, treeGit(p))).map((refs) => refs.filter((ref) => !isTracking(ref)));
}

/** What the last fetch brought in under no remote-tracking ref, as a fetch by URL does. */
async function fetchedAside(p: ProveLeftoverParams): Step<ReadonlyArray<string>> {
  const refs = await refsOf(p, treeGit(p));
  if (refs.isErr()) return err(refs.error);
  const tracked = new Set(refs.value.filter(isTracking).map(({ sha }) => sha));
  return (await shell(p, READ_FETCHED, [p.worktreeDir])).map((shas) =>
    fields(shas, "\n").filter((sha) => !tracked.has(sha)),
  );
}

/** Each tag is the remote's, by name and by object: an annotated one has a message of its own. */
async function checkTags(p: ProveLeftoverParams): Step<void> {
  const own = await ownRefs(p);
  if (own.isErr()) return err(own.error);
  if (own.value.some(({ name }) => name === "refs/stash")) return err(kept("stash"));
  const remote = await refsOf(p, remoteGit(p));
  if (remote.isErr()) return err(remote.error);
  const published = new Set(remote.value.map(({ name, sha }) => `${name} ${sha}`));
  const tags = own.value.filter(({ name }) => name.startsWith("refs/tags/"));
  if (
    !tags.every(({ name, sha }) =>
      published.has(`${REMOTE_REFS}/tags/${name.slice("refs/tags/".length)} ${sha}`),
    )
  ) {
    return err(kept("tag"));
  }
  const others = own.value.filter(({ name }) => !name.startsWith("refs/tags/"));
  return others.every(({ type }) => type === "commit") ? ok() : err(kept("git_state"));
}

/**
 * Every commit HEAD, a branch, a reflog or ORIG_HEAD names, or a fetch left aside, is reachable from a ref just
 * fetched, or is Cogmo's own staging commit over a tree that is: publishing
 * signs a new commit on that tree (`publishStaged`).
 */
async function checkCommits(p: ProveLeftoverParams): Step<void> {
  const own = await ownRefs(p);
  if (own.isErr()) return err(own.error);
  const head = await local(p, treeGit(p), ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.isErr()) return err(head.error);
  const logged = await shell(p, READ_LOGGED, [p.worktreeDir]);
  if (logged.isErr()) return err(logged.error);
  const aside = await fetchedAside(p);
  if (aside.isErr()) return err(aside.error);
  const tips = R.unique([
    head.value.trim(),
    ...aside.value,
    ...own.value.filter(({ name }) => !name.startsWith("refs/tags/")).map(({ sha }) => sha),
    ...logged.value.split(/\s+/).filter((sha) => sha !== "" && !/^0+$/.test(sha)),
  ]);
  if (!tips.every((sha) => /^[0-9a-f]{40}$/.test(sha))) return err(kept("git_state"));
  const missing = await local(p, remoteGit(p), [
    "rev-list",
    `--max-count=${MAX_COMMITS}`,
    ...tips,
    "--not",
    `--glob=${REMOTE_REFS}/*`,
  ]);
  if (missing.isErr()) return err(missing.error);
  const excused = await checkUnpublished(p, fields(missing.value, "\n"));
  return excused.isErr() ? err(excused.error) : checkLastMessage(p, tips);
}

/** Each commit the remote lacks is Cogmo's staging commit over a published tree. */
async function checkUnpublished(
  p: ProveLeftoverParams,
  unpublished: ReadonlyArray<string>,
): Step<void> {
  if (unpublished.length === 0) return ok();
  if (unpublished.length >= MAX_COMMITS) return err(kept("commits"));
  const trees = await taskTrees(p);
  if (trees.isErr()) return err(trees.error);
  for (const sha of unpublished) {
    const text = await local(p, remoteGit(p), ["cat-file", "commit", sha]);
    if (text.isErr()) return err(text.error);
    const tree = stagedTree(text.value, p.taskId);
    if (tree === null || !trees.value.has(tree)) return err(kept("commits"));
  }
  return ok();
}

/** The last message written is one of these commits', so none is left of a commit that failed. */
async function checkLastMessage(p: ProveLeftoverParams, tips: ReadonlyArray<string>): Step<void> {
  const last = await shell(p, READ_LAST_MESSAGE, [p.worktreeDir]);
  if (last.isErr()) return err(last.error);
  const text = last.value.trim();
  if (text === "") return ok();
  const messages = await local(p, remoteGit(p), ["log", "--no-walk", "-z", "--format=%B", ...tips]);
  return messages.andThen((listed) =>
    listed.split("\0").some((message) => message.trim() === text) ? ok() : err(kept("git_state")),
  );
}

/** The trees the task's branch and its pull request hold on the remote. */
async function taskTrees(p: ProveLeftoverParams): Step<ReadonlySet<string>> {
  const remote = await refsOf(p, remoteGit(p));
  if (remote.isErr()) return err(remote.error);
  const names = remote.value
    .map(({ name }) => name)
    .filter(
      (name) =>
        name === `${REMOTE_REFS}/heads/${p.branch}` ||
        name === `${REMOTE_REFS}/pull/${p.prNumber}/head`,
    );
  if (names.length === 0) return ok(new Set());
  const listed = await local(p, remoteGit(p), [
    "log",
    `--max-count=${MAX_COMMITS}`,
    "--format=%T",
    ...names,
  ]);
  return listed.map((out) => new Set(fields(out, "\n")));
}

/**
 * The tree of a commit that is, to its last header, the one `stageWorktree`
 * makes for the task; null for any other, whose message or author would be lost.
 */
function stagedTree(commit: string, taskId: string): string | null {
  const own =
    /^tree (?<tree>[0-9a-f]{40})\n(?:parent [0-9a-f]{40}\n)?author (?<author>[^\n]*) \d+ [+-]\d{4}\ncommitter (?<committer>[^\n]*) \d+ [+-]\d{4}\n\n(?<message>[\s\S]*)$/.exec(
      commit,
    )?.groups;
  if (own === undefined) return null;
  const { authorName, message } = stagingCommit(taskId);
  const identity = `${authorName} <${COGMO_COMMIT_EMAIL}>`;
  return own.author === identity && own.committer === identity && own.message === `${message}\n`
    ? (own.tree ?? null)
    : null;
}

/**
 * The files are HEAD's, byte for byte. A new index has no recorded times or
 * flags, so git hashes every file, and the empty attribute source leaves no
 * filter, `ident` or line-ending rule to hide a difference.
 */
async function checkFiles(p: ProveLeftoverParams): Step<void> {
  const env = { GIT_INDEX_FILE: `${p.scratchDir}/fresh-index` };
  const read = await local(p, treeGit(p), ["read-tree", "HEAD"], { env });
  if (read.isErr()) return err(read.error);
  const status = await local(
    p,
    treeGit(p),
    [
      "-c",
      "core.bare=false",
      "-c",
      "core.excludesFile=/dev/null",
      `--attr-source=${EMPTY_TREE_SHA}`,
      ...["--work-tree", p.worktreeDir],
      ...["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
      "--ignored=matching",
    ],
    { env, timeoutMs: STATUS_TOTAL_MS },
  );
  if (status.isErr()) return err(status.error);
  const [ignored, changed] = R.partition(fields(status.value, "\0"), (e) => e.startsWith("!! "));
  if (changed.length > 0) return err(kept("files"));
  return ignored.every((entry) => inBuildOutput(entry.slice("!! ".length)))
    ? ok()
    : err(kept("ignored_files"));
}

/** Whether a directory on `path` is build output; git ends a directory it lists whole with a slash. */
function inBuildOutput(path: string): boolean {
  return path
    .split("/")
    .slice(0, -1)
    .some((dir) => BUILD_OUTPUT_DIRS.has(dir));
}
