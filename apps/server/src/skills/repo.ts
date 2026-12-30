import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import * as R from "remeda";
import type {
  CodingRepoRow,
  CodingStore,
  RepoVerifySettings,
} from "../agent/coding/store/index.js";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { SKILLS_INSTALL_COMMAND, SKILLS_VERIFY_COMMAND } from "./toolchain.js";

const execFileP = promisify(execFile);
const log = logger.child({ component: "skills.repo" });

/**
 * Well-known `coding_repos.name` for the skill library. `delegate_coding`
 * resolves repo config by name, so this string is part of the
 * agent-facing contract — see `src/skills/skills-tool.ts`'s
 * `SKILLS_PROMPT_GUIDANCE`.
 */
export const SKILLS_CODING_REPO_NAME = "skills";

/**
 * Pre-receive hook installed on the bare skills repo. Enforces two invariants
 * (`design/skills.md` → Repo invariants):
 *
 *   1. Direct pushes to `main` are rejected unconditionally. Cogmo advances
 *      `main` via `git update-ref` directly on the bare repo's filesystem,
 *      bypassing the hook by design. No env-var escape hatch.
 *
 *   2. Force pushes / non-fast-forward updates are rejected on every branch.
 *      `skill_deploys.git_sha` references specific commits; rewriting history
 *      would dangle live skills.
 */
const ZERO_REF = "0000000000000000000000000000000000000000";

// POSIX `/bin/sh` (no bash-isms in the body) so the hook runs on hosts
// shipping only dash/busybox-ash. The script uses only `[ ... ]`, `read`,
// `echo`, and `git` — all in POSIX.
const PRE_RECEIVE_HOOK = `#!/bin/sh
# Managed by Cogmo (src/skills/repo.ts). Do not edit — overwritten on boot.

while read oldrev newrev refname; do
  if [ "$refname" = "refs/heads/main" ]; then
    echo "Direct pushes to main are not allowed. Use 'cogmo skills register'." >&2
    exit 1
  fi
  # Skip create / delete (zero ref); only validate fast-forward on updates.
  if [ "$oldrev" != "${ZERO_REF}" ] && [ "$newrev" != "${ZERO_REF}" ]; then
    if ! git merge-base --is-ancestor "$oldrev" "$newrev"; then
      echo "Force push / non-fast-forward not allowed on $refname" >&2
      exit 1
    fi
  fi
done
`;

export interface BootstrapSkillsRepoResult {
  /** True iff `git init --bare` ran in this call (i.e. the repo did not exist before). */
  initialized: boolean;
  /** Absolute path of the bare repo. */
  path: string;
}

/**
 * Idempotently bring the skills bare repo to its expected state. Safe to call
 * on every boot — the hook is rewritten unconditionally so a Cogmo upgrade
 * that tightens the policy takes effect on existing deployments. The repo
 * itself is only created on first call, which callers serialize with the
 * bootstrap lock: two first-time `git init --bare` on one path can fail on
 * git's config lock. The hook install is safe concurrently.
 *
 * HEAD is pinned to `refs/heads/main` unconditionally via `symbolic-ref`.
 * `git init` honours the host's `init.defaultBranch` config (still `master`
 * on older git or hosts that never opted in), and the `pre-receive` hook
 * gates only `main` — a HEAD pointing at `master` would let direct pushes
 * to `master` slip the gate and would hand any pre-first-register clone
 * an empty `master` working tree. The `symbolic-ref` call runs on every
 * boot so existing deployments converge without an operator step; we
 * deliberately don't pass `--initial-branch=main` to `git init` because
 * it's a 2.28+-only flag and the `symbolic-ref` line below makes the same
 * guarantee on every git version without a compat gate.
 */
export async function bootstrapSkillsRepo(params: {
  path: string;
}): Promise<BootstrapSkillsRepoResult> {
  const repoPath = params.path;
  await mkdir(repoPath, { recursive: true });

  const initialized = !existsSync(join(repoPath, "HEAD"));
  if (initialized) {
    log.info({ path: repoPath }, "initializing bare skills repo");
    await execFileP("git", ["init", "--bare", repoPath]);
  }

  await execFileP("git", ["-C", repoPath, "symbolic-ref", "HEAD", "refs/heads/main"]);
  await installHook(repoPath, "pre-receive", PRE_RECEIVE_HOOK);

  return { initialized, path: repoPath };
}

/**
 * Atomically write a hook file and chmod it executable. Atomicity (write to a
 * temp file + rename) prevents a half-written hook from being executed if the
 * process is killed mid-boot — Linux `rename(2)` is atomic on the same
 * filesystem. The temp name is unique per call, so concurrent bootstraps on
 * one path (boot racing the wizard) each rename their own file and the last
 * rename wins with identical content. Git runs only exact hook names, so a
 * temp file a crash leaves behind is inert.
 */
async function installHook(repoPath: string, name: string, content: string): Promise<void> {
  const hookPath = join(repoPath, "hooks", name);
  const tmpPath = `${hookPath}.${randomUUID()}.tmp`;
  await mkdir(dirname(hookPath), { recursive: true });
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o755 });
    await chmod(tmpPath, 0o755);
    await rename(tmpPath, hookPath);
  } catch (e) {
    await rm(tmpPath, { force: true });
    throw e;
  }
}

/** Exported for tests so they can assert the hook content matches what was installed. */
export const PRE_RECEIVE_HOOK_CONTENT: string = PRE_RECEIVE_HOOK;

/**
 * Read `origin` URL from a git repo. Returns `null` when no `origin` is set
 * (`git remote get-url` exits 2); any other git failure is propagated —
 * silently swallowing it would mask a corrupt repo or missing git as "no
 * remote", which is a worse failure mode than crashing.
 *
 * Shared across the wizard, the `cogmo migrate-skills-remote` CLI, the
 * `configureSkillsRemote` helper, and the runner's mirror-push path.
 */
export async function readOriginUrl(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP("git", ["-C", repoPath, "remote", "get-url", "origin"]);
    return stdout.trim();
  } catch (e) {
    if ((e as { code?: number }).code === 2) return null;
    throw e;
  }
}

export type EnsureSkillsCodingRepoResult =
  | {
      /** No `origin` on the bare repo. Row is not inserted; `delegate_coding({repo:"skills"})`
       * will fail until the operator runs the wizard or `cogmo migrate-skills-remote`. */
      kind: "skipped_no_origin";
      localPath: string;
    }
  | {
      /** Row inserted on this call. */
      kind: "created";
      name: string;
      localPath: string;
      remoteUrl: string;
    }
  | {
      /** Existing row's `remote_url` was stale and has been updated to match the bare repo's origin. */
      kind: "updated";
      name: string;
      localPath: string;
      remoteUrl: string;
      previousRemoteUrl: string;
    }
  | {
      /** Row already present, its `remote_url` in sync. */
      kind: "unchanged";
      name: string;
      localPath: string;
      remoteUrl: string;
    };

export interface EnsureSkillsCodingRepoDeps {
  runInTx: Transactor;
  codingStore: CodingStore;
}

export interface EnsureSkillsCodingRepoArgs {
  skillsRepoPath: string;
}

/**
 * Idempotently ensure `coding_repos.skills` reflects the bare repo's current
 * `origin`, and carries Cogmo's verify settings. Called at boot, after the
 * toolchain commit, and at the end of {@link configureSkillsRemote}.
 *
 * The bare repo's `origin` is the source of truth — this function mirrors it
 * into the DB row. Four outcomes (discriminated by `kind`):
 *
 *   - `skipped_no_origin` — bare repo has no `origin` attached. We refuse to
 *     write a `remote_url=""` row because the coding-delegation pipeline
 *     can't operate without a reachable remote (verify pushes the task's
 *     branch and opens its PR there, `register` mirrors `main` to it). The
 *     wizard / `cogmo migrate skills-remote` CLI is the path to attach one.
 *   - `created` — no row existed, origin is present: row inserted.
 *   - `updated` — row existed with a stale `remote_url`: column updated
 *     (`CodingStore.updateRepoRemoteUrl`).
 *   - `unchanged` — row present, its `remote_url` in sync.
 *
 * The verify settings are {@link SKILLS_VERIFY_SETTINGS}, which run the
 * toolchain's `.cogmo/prepare` and `.cogmo/verify` (design/skills-deploy.md → The
 * skills repo toolchain): inserted with the row, and written over any other
 * values whenever a row exists, `origin` or not.
 *
 * Reads the row, then `origin`, in one transaction: the snapshot predates the
 * `origin` read, so a boot racing the wizard can't write an older URL back; a
 * concurrent write fails this one with `40001`, and the retry re-reads both.
 *
 * Its other knobs on first insert match those `Transport.repos.add` uses for
 * user-added repos. `maxConcurrentTasks: 1` is intentional — register
 * is single-writer on `refs/heads/main` and parallel skill-author tasks would
 * compete to fast-forward the same ref.
 */
export async function ensureSkillsCodingRepo(
  deps: EnsureSkillsCodingRepoDeps,
  args: EnsureSkillsCodingRepoArgs,
): Promise<EnsureSkillsCodingRepoResult> {
  return deps.runInTx(async (tx) => {
    const existing = await deps.codingStore.getRepoByName(tx, SKILLS_CODING_REPO_NAME);
    if (existing !== undefined) await writeVerifySettings(deps.codingStore, tx, existing);
    const remoteUrl = await readOriginUrl(args.skillsRepoPath);
    if (!remoteUrl) {
      log.warn(
        { localPath: args.skillsRepoPath },
        "skills bare repo has no `origin` configured — `delegate_coding({repo:'skills'})` " +
          "will fail until the wizard or `cogmo migrate-skills-remote` runs",
      );
      return { kind: "skipped_no_origin", localPath: args.skillsRepoPath };
    }

    // On a miss, a keyed insert, so concurrent bootstraps converge on one row
    // (`.agents/rules/store-pattern.md` → Keyed inserts).
    const { kind, row } =
      existing === undefined
        ? await deps.codingStore.insertOrRecoverRepo(tx, {
            name: SKILLS_CODING_REPO_NAME,
            localPath: args.skillsRepoPath,
            defaultBranch: "main",
            remoteUrl,
            devcontainer: null,
            allowedBackends: ["claude"],
            ...SKILLS_VERIFY_SETTINGS,
            taskTokenBudget: 200_000,
            taskWallTimeSeconds: 1800,
            maxConcurrentTasks: 1,
          })
        : { kind: "recovered" as const, row: existing };
    // A row a concurrent bootstrap inserted after the read missed.
    if (existing === undefined) await writeVerifySettings(deps.codingStore, tx, row);
    if (kind === "new") {
      log.info(
        { name: row.name, localPath: row.localPath, remoteUrl },
        "registered skills coding_repos row",
      );
      return {
        kind: "created",
        name: row.name,
        localPath: row.localPath,
        remoteUrl: row.remoteUrl,
      };
    }
    if (row.remoteUrl === remoteUrl) {
      return { kind: "unchanged", name: row.name, localPath: row.localPath, remoteUrl };
    }
    await deps.codingStore.updateRepoRemoteUrl(tx, row.id, remoteUrl);
    log.info(
      { name: row.name, previousRemoteUrl: row.remoteUrl, remoteUrl },
      "synced skills coding_repos.remote_url from bare repo origin",
    );
    return {
      kind: "updated",
      name: row.name,
      localPath: row.localPath,
      remoteUrl,
      previousRemoteUrl: row.remoteUrl,
    };
  });
}

/** The skills repo's verify settings: nobody reads a drafted skill before its tests run. */
const SKILLS_VERIFY_SETTINGS: RepoVerifySettings = {
  verifyCommand: SKILLS_VERIFY_COMMAND,
  verifyInstallCommand: SKILLS_INSTALL_COMMAND,
  authorRunsCode: false,
};

/** Write {@link SKILLS_VERIFY_SETTINGS} over the row's when any differs. */
async function writeVerifySettings(
  store: CodingStore,
  tx: Transaction,
  row: CodingRepoRow,
): Promise<void> {
  const { verifyCommand, verifyInstallCommand, authorRunsCode } = row;
  if (
    R.isDeepEqual({ verifyCommand, verifyInstallCommand, authorRunsCode }, SKILLS_VERIFY_SETTINGS)
  ) {
    return;
  }
  await store.updateRepoVerifySettings(tx, row.id, SKILLS_VERIFY_SETTINGS);
  log.info(
    { name: row.name, previousVerifyCommand: row.verifyCommand },
    "wrote the skills repo's verify settings",
  );
}
