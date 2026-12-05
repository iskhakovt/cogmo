/**
 * `Transport.repos.cloneAndAdd` exercises real `git clone` against a
 * file:// URL backed by a fresh `git init --bare`. Mocked `CodingStore`
 * and `SecretsStore` keep the test fast and DB-free; the goal is to
 * verify the orchestration: identity resolved → askpass helper threaded
 * → git clone → store insert.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "../../agent/coding/store/index.js";
import { runGit, withGitAskpass } from "../../secrets/git-askpass.js";
import {
  type GitHubIdentity,
  gitHubIdentitySecretName,
  serializeGitHubIdentity,
} from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { createRepos } from "./repos.js";

// `runGit` stays real; the spy lets one test make the clone reject with a
// value that is not an Error.
vi.mock("../../secrets/git-askpass.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../secrets/git-askpass.js")>();
  return { ...actual, runGit: vi.fn(actual.runGit) };
});

const VALID_IDENTITY: GitHubIdentity = {
  pat: "ghp_dummy_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----",
  sshPublicKey: "ssh-ed25519 AAAA cogmo-bot",
  login: "cogmo-bot",
  id: "1",
};

class FakeSecretsStore implements Pick<SecretsStore, "getSecret"> {
  #values = new Map<string, string>();
  async getSecret(_tx: unknown, name: string): Promise<string | undefined> {
    return this.#values.get(name);
  }
  set(name: string, value: string): void {
    this.#values.set(name, value);
  }
}

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx = (cb: (tx: never) => unknown) => cb(FAKE_TX);

function fakeCodingStore(overrides: Partial<CodingStore> = {}): CodingStore {
  const repos = new Map<string, CodingRepoRow>();
  return {
    insertRepo: vi.fn(async (_tx: unknown, params) => {
      if (repos.has(params.name)) return err({ kind: "repo_name_taken", name: params.name });
      const row: CodingRepoRow = {
        id: `r-${repos.size + 1}`,
        name: params.name,
        localPath: params.localPath,
        defaultBranch: params.defaultBranch,
        remoteUrl: params.remoteUrl,
        devcontainer: params.devcontainer,
        allowedBackends: params.allowedBackends,
        verifyCommand: params.verifyCommand,
        taskTokenBudget: params.taskTokenBudget,
        taskWallTimeSeconds: params.taskWallTimeSeconds,
        maxConcurrentTasks: params.maxConcurrentTasks,
        identityName: params.identityName ?? "default",
        verifyTimeoutSeconds: params.verifyTimeoutSeconds ?? 600,
        createdAt: new Date(),
      };
      repos.set(params.name, row);
      return ok(row);
    }),
    getRepoByName: vi.fn(async (_tx: unknown, name: string) => repos.get(name) ?? null),
    getRepoById: vi.fn(),
    listRepos: vi.fn(async () => [...repos.values()]),
    removeRepo: vi.fn(),
    removeRepoIfIdle: vi.fn(),
    insertTask: vi.fn(),
    listTasksForConversation: vi.fn(async () => []),
    getTask: vi.fn(),
    setTaskWorktreeAssignment: vi.fn(),
    setTaskSessionId: vi.fn(),
    setTaskContainerId: vi.fn(),
    setTaskPlan: vi.fn(),
    setTaskPrUrl: vi.fn(),
    setTaskResourceUsage: vi.fn(),
    countActiveTasksForRepo: vi.fn(async () => 0),
    transitionTaskStatus: vi.fn(),
    approvePlanIfPending: vi.fn(),
    cancelTaskIfActive: vi.fn(),
    ...overrides,
  } as CodingStore;
}

let bareRepoUrl: string;
let bareRoot: string;
let tempRoot: string;

beforeAll(async () => {
  // Create a bare upstream the test will clone from. file:// URLs let `git
  // clone` work without network.
  bareRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-bare-"));
  const work = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-work-"));
  await withGitAskpass("dummy", async (env) => {
    await runGit(["init", "--bare", "--quiet", bareRoot], env);
    await runGit(["init", "--quiet", "--initial-branch=main", work], env);
    await runGit(["-C", work, "config", "user.email", "test@example.com"], env);
    await runGit(["-C", work, "config", "user.name", "Test"], env);
    writeFileSync(join(work, "README.md"), "hi\n");
    await runGit(["-C", work, "add", "."], env);
    await runGit(["-C", work, "commit", "--quiet", "-m", "init"], env);
    await runGit(["-C", work, "remote", "add", "origin", bareRoot], env);
    await runGit(["-C", work, "push", "--quiet", "origin", "main"], env);
  });
  bareRepoUrl = `file://${bareRoot}`;
});

afterAll(() => {
  rmSync(bareRoot, { recursive: true, force: true });
});

let secretsStore: FakeSecretsStore;
let codingStore: CodingStore;

beforeAll(() => {
  secretsStore = new FakeSecretsStore();
  secretsStore.set(gitHubIdentitySecretName("default"), serializeGitHubIdentity(VALID_IDENTITY));
});

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function makeRepos(
  opts: { reposDir?: string; withSecretsStore?: boolean; withCodingStore?: boolean } = {},
) {
  codingStore = fakeCodingStore();
  return createRepos({
    runInTx: fakeRunInTx as never,
    codingStore: opts.withCodingStore !== false ? codingStore : undefined,
    secretsStore:
      opts.withSecretsStore !== false ? (secretsStore as unknown as SecretsStore) : undefined,
    reposDir: opts.reposDir,
  });
}

describe("Transport.repos.cloneAndAdd", () => {
  it("returns sandbox_disabled when no codingStore is wired", async () => {
    const repos = makeRepos({ withCodingStore: false });
    const result = await repos.cloneAndAdd({
      name: "x",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe("sandbox_disabled");
  });

  it("returns github_identity_unavailable when no secretsStore is wired", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot, withSecretsStore: false });
    const result = await repos.cloneAndAdd({
      name: "x",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe("github_identity_unavailable");
  });

  it("returns github_identity_unavailable when no reposDir is wired", async () => {
    const repos = makeRepos({});
    const result = await repos.cloneAndAdd({
      name: "x",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe("github_identity_unavailable");
  });

  it("returns github_identity_unavailable when the named identity is missing", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const empty = new FakeSecretsStore();
    codingStore = fakeCodingStore();
    const repos = createRepos({
      runInTx: fakeRunInTx as never,
      codingStore,
      secretsStore: empty as unknown as SecretsStore,
      reposDir: tempRoot,
    });
    const result = await repos.cloneAndAdd({
      name: "x",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.code).toBe("github_identity_unavailable");
      if (result.error.code === "github_identity_unavailable") {
        expect(result.error.reason).toMatch(/not configured/i);
      }
    }
  });

  it("clones a real git remote and registers it on success", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });

    const result = await repos.cloneAndAdd({
      name: "fixture",
      remoteUrl: bareRepoUrl,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.name).toBe("fixture");
      expect(result.value.localPath).toBe(join(tempRoot, "fixture"));
      expect(result.value.remoteUrl).toBe(bareRepoUrl);
    }
    expect(codingStore.insertRepo).toHaveBeenCalledTimes(1);
  });

  it("returns repo_name_taken when a repo with the same name is already registered", async () => {
    // Pre-check on `getRepoByName` short-circuits before the clone, so a
    // re-add with the same name surfaces the registry collision rather
    // than running the clone and tripping `repo_local_path_exists`.
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });
    await repos.cloneAndAdd({ name: "twice", remoteUrl: bareRepoUrl });

    const result = await repos.cloneAndAdd({
      name: "twice",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe("repo_name_taken");
  });

  it("returns repo_name_taken when the name is taken between the pre-check and the insert", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });
    vi.mocked(codingStore.insertRepo).mockResolvedValueOnce(
      err({ kind: "repo_name_taken", name: "raced" }),
    );

    const result = await repos.cloneAndAdd({ name: "raced", remoteUrl: bareRepoUrl });

    expect(result._unsafeUnwrapErr()).toEqual({ code: "repo_name_taken", name: "raced" });
  });

  it("returns repo_local_path_exists when the dir is on disk but no DB row exists", async () => {
    // Stale-checkout case: a directory was left behind by a prior failed
    // run (or manual operator action), but no `coding_repos` row points at
    // it. The DB pre-check passes, the filesystem check fires next.
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(tempRoot, "stale"));

    const result = await repos.cloneAndAdd({
      name: "stale",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe("repo_local_path_exists");
  });

  it("rejects an invalid name before touching the filesystem", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });
    const result = await repos.cloneAndAdd({
      name: "../escape",
      remoteUrl: bareRepoUrl,
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.code).toBe("repo_invalid_input");
      if (result.error.code === "repo_invalid_input") expect(result.error.field).toBe("name");
    }
  });

  it("returns repo_clone_failed when the remote URL is unreachable", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });
    const result = await repos.cloneAndAdd({
      name: "broken",
      remoteUrl: "file:///path/that/does/not/exist",
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe("repo_clone_failed");
  });

  it("refuses a remote URL carrying credentials before cloning", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const repos = makeRepos({ reposDir: tempRoot });
    vi.mocked(runGit).mockClear();

    const result = await repos.cloneAndAdd({
      name: "creds",
      remoteUrl: "https://user:ghp_secret@github.invalid/o/r.git",
    });

    const error = result._unsafeUnwrapErr();
    expect(error.code).toBe("repo_invalid_input");
    if (error.code === "repo_invalid_input") expect(error.field).toBe("remoteUrl");
    expect(runGit).not.toHaveBeenCalled();
    expect(codingStore.insertRepo).not.toHaveBeenCalled();
  });

  it("clones a remote URL that starts with a dash as a repository, not an option", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    const remoteUrl = "-dash@host.invalid:o/r.git";
    // insteadOf points the dash-leading URL at the fixture once git reads it as a repository.
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", `url.${bareRepoUrl}.insteadOf`);
    vi.stubEnv("GIT_CONFIG_VALUE_0", remoteUrl);
    try {
      const repos = makeRepos({ reposDir: tempRoot });
      const result = await repos.cloneAndAdd({ name: "dash", remoteUrl });
      expect(result._unsafeUnwrap().remoteUrl).toBe(remoteUrl);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports a clone that rejects with a non-Error value by its string form", async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "cogmo-cloneAndAdd-r-"));
    vi.mocked(runGit).mockRejectedValueOnce("fatal: remote hung up");
    const repos = makeRepos({ reposDir: tempRoot });
    const result = await repos.cloneAndAdd({ name: "strthrow", remoteUrl: bareRepoUrl });
    expect(result._unsafeUnwrapErr()).toEqual({
      code: "repo_clone_failed",
      reason: "fatal: remote hung up",
    });
  });

  // Suppress unused-binding warnings when CodingTaskRow isn't referenced
  // in the test body. Imported only so the fakeCodingStore's `as CodingStore`
  // cast is grounded in the same shape the production type expects.
  void ({} as CodingTaskRow);
});
