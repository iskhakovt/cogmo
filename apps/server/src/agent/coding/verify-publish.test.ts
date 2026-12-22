import { RequestError } from "@octokit/request-error";
import type { Octokit } from "@octokit/rest";
import { CancelledFailure } from "@temporalio/common";
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  fakeCodingSandbox,
  fakeExecHandle,
  identitySecrets,
  insertCodingTaskAt,
  PARKED_PR_METADATA,
} from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  GITHUB_REQUEST_TIMEOUT_MS,
  OPEN_PULL_REQUEST_TIMEOUT_MS,
  READ_RETRY_WINDOW_MS,
  RECORD_PR_OPENED_DEADLINE_MS,
  RECORD_PR_OPENED_TIMEOUT_MS,
} from "./github-budgets.js";
import { DrizzleCodingStore } from "./store/index.js";
import { commitAndPush, markPushed, recordPrOpened } from "./verify-publish.js";

/** An attempt whose activity is live: its cancellation never fires. */
const LIVE = new AbortController().signal;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const TOKEN = "coding-task-verify:cli-done-t@run-1";
const OTHER = "coding-task-verify:cli-done-t@run-0";
const ASSIGNMENT = { type: "host-path", branch: "cogmo/t", worktreePath: "/worktrees/t" } as const;
const BOUNDS = { cancellation: new AbortController().signal, intervalMs: 3_600_000 };
const SHA = "b".repeat(40);
const LIVE_STATE = {
  taskId: "t",
  containerRowId: "row-1",
  dockerId: "docker-1",
} as const;

/** A task the verify run `token` claimed at `verifying`. */
async function verifyingTask(token: string): Promise<string> {
  const taskId = await insertCodingTaskAt(tx, store, "pending_verify", ASSIGNMENT);
  await tx((trx) =>
    store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: token }),
  );
  return taskId;
}

/** A task the verify run `TOKEN` moved to `pushed`. */
async function pushedTask(): Promise<string> {
  const taskId = await verifyingTask(TOKEN);
  expectOk(await markPushed(writeDeps(), { taskId, token: TOKEN, branchSha: SHA }));
  return taskId;
}

function writeDeps() {
  return {
    runInTx: tx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  };
}

type PullsGet = (params: { request: { signal: AbortSignal } }) => Promise<unknown>;
type PrAnswer = { number: number; sha: string } | Error;

/**
 * An octokit whose `pulls.get` answers PR `number` at head `sha`, or rejects:
 * one answer per call, the last repeated.
 */
function prClient(...answers: [PrAnswer, ...PrAnswer[]]): {
  factory: (pat: string) => Octokit;
  get: Mock<PullsGet>;
} {
  const queue = [...answers];
  const get = vi.fn<PullsGet>(async () => {
    const pr = expectDefined(queue.length > 1 ? queue.shift() : queue[0], "an answer");
    if (pr instanceof Error) throw pr;
    return {
      data: {
        number: pr.number,
        html_url: `https://github.com/example/fixture/pull/${pr.number}`,
        created_at: "2026-12-21T10:00:00Z",
        head: { sha: pr.sha },
      },
    };
  });
  // A partial client: `recordPrOpened` calls `pulls.get` alone.
  return { factory: () => ({ pulls: { get } }) as unknown as Octokit, get };
}

function requestError(status: number, message: string): RequestError {
  return new RequestError(message, status, {
    request: { method: "GET", url: "https://api.github.com/repos/o/r/pulls/9", headers: {} },
  });
}

async function owed(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return due.flatMap((d) => (d.kind === "parsed" ? [d.row.eventId] : []));
}

const row = async (taskId: string) =>
  expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");

describe("markPushed", () => {
  it("moves verifying → pushed under the run's token with pushed owed", async () => {
    const taskId = await verifyingTask(TOKEN);

    expect(expectOk(await markPushed(writeDeps(), { taskId, token: TOKEN, branchSha: SHA }))).toBe(
      "advanced",
    );

    expect((await row(taskId)).status).toBe("pushed");
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });

  it("leaves a task another run claimed, owing nothing", async () => {
    const taskId = await verifyingTask(OTHER);

    expect(
      (await markPushed(writeDeps(), { taskId, token: TOKEN, branchSha: SHA }))._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "moved", status: "verifying" });
    expect((await row(taskId)).status).toBe("verifying");
    expect(await owed()).toEqual([]);
  });

  it("a repeat after its own commit returns its success, owing nothing more", async () => {
    const taskId = await pushedTask();

    expect(expectOk(await markPushed(writeDeps(), { taskId, token: TOKEN, branchSha: SHA }))).toBe(
      "advanced",
    );
    expect((await row(taskId)).status).toBe("pushed");
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });

  it("a repeat after its own commit and a Cancel returns ended", async () => {
    const taskId = await pushedTask();
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    expect(
      (await markPushed(writeDeps(), { taskId, token: TOKEN, branchSha: SHA }))._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
  });

  it("a repeat under another run's token leaves the pushed task alone", async () => {
    const taskId = await pushedTask();

    expect(
      (await markPushed(writeDeps(), { taskId, token: OTHER, branchSha: SHA }))._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "moved", status: "pushed" });
  });
});

describe("recordPrOpened", () => {
  const deps = (octokitFactory: (pat: string) => Octokit) => ({
    ...writeDeps(),
    secretsStore: identitySecrets(),
    octokitFactory,
    githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
    recordPrOpenedDeadlineMs: RECORD_PR_OPENED_DEADLINE_MS,
  });

  it("attaches the PR and moves pushed → pr_open with pr-opened owed", async () => {
    const taskId = await pushedTask();

    const recorded = await recordPrOpened(
      deps(prClient({ number: 9, sha: SHA }).factory),
      {
        taskId,
        token: TOKEN,
        prNumber: 9,
        branchSha: SHA,
      },
      LIVE,
    );

    expect(expectOk(recorded)).toBe("advanced");
    const task = await row(taskId);
    expect(task.status).toBe("pr_open");
    expect(task.prMetadata).toEqual({
      url: "https://github.com/example/fixture/pull/9",
      number: 9,
      branchSha: SHA,
      openedAt: "2026-12-21T10:00:00Z",
    });
    expect(await owed()).toEqual([`pushed-${taskId}`, `pr-opened-${taskId}`]);
  });

  it("advances a pushed row the reconcile or the cutover already attached the PR to", async () => {
    const taskId = await pushedTask();
    const args = { taskId, token: TOKEN, prNumber: 9, branchSha: SHA };
    const client = prClient({ number: 9, sha: SHA }).factory;
    await tx((trx) =>
      store.attachTaskPr(trx, taskId, {
        url: "https://github.com/example/fixture/pull/9",
        number: 9,
        branchSha: SHA,
        openedAt: "2026-12-21T10:00:00Z",
      }),
    );

    expect(expectOk(await recordPrOpened(deps(client), args, LIVE))).toBe("advanced");
    expect((await row(taskId)).status).toBe("pr_open");
  });

  it("fails the task pr_open_failed when the PR's head is not the published tip", async () => {
    const taskId = await pushedTask();

    const recorded = await recordPrOpened(
      deps(prClient({ number: 9, sha: "c".repeat(40) }).factory),
      {
        taskId,
        token: TOKEN,
        prNumber: 9,
        branchSha: SHA,
      },
      LIVE,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "pr_open_failed" });
    const task = await row(taskId);
    expect(task.failureDetail).toMatch(/^PR #9 head c+ is not the published b+$/);
    expect(task.prMetadata).toBeNull();
  });

  it("a repeat after its own record returns its success with GitHub down, owing nothing more", async () => {
    const taskId = await pushedTask();
    const args = { taskId, token: TOKEN, prNumber: 9, branchSha: SHA };
    const client = prClient({ number: 9, sha: SHA }).factory;
    expectOk(await recordPrOpened(deps(client), args, LIVE));

    const down = prClient(requestError(404, "Not Found")).factory;
    expect(expectOk(await recordPrOpened(deps(down), args, LIVE))).toBe("advanced");
    const task = await row(taskId);
    expect(task.status).toBe("pr_open");
    expect(task.claimedByRunId).toBe(TOKEN);
    expect(await owed()).toEqual([`pushed-${taskId}`, `pr-opened-${taskId}`]);
  });

  it("a repeat after its own failure returns that failure, though the PR now reads", async () => {
    const taskId = await pushedTask();
    const args = { taskId, token: TOKEN, prNumber: 9, branchSha: SHA };
    const down = prClient(requestError(404, "Not Found")).factory;
    await recordPrOpened(deps(down), args, LIVE);

    const repeated = await recordPrOpened(
      deps(prClient({ number: 9, sha: SHA }).factory),
      args,
      LIVE,
    );

    expect(repeated._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "pr_open_failed" });
    expect(await owed()).toEqual([`pushed-${taskId}`, `task-failed-${taskId}`]);
  });

  it("another run's token advances nothing", async () => {
    const taskId = await pushedTask();
    const args = { taskId, token: OTHER, prNumber: 9, branchSha: SHA };
    const client = prClient({ number: 9, sha: SHA }).factory;

    expect((await recordPrOpened(deps(client), args, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "moved",
      status: "pushed",
    });
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });

  it.each(["TIMED_OUT", "NOT_FOUND", "CANCELLED", "WORKER_SHUTDOWN"])(
    "an attempt aborted by %s records no failure for the read it cut off",
    async (reason) => {
      const taskId = await pushedTask();
      const aborted = new AbortController();
      const cancelled = new CancelledFailure(reason);
      aborted.abort(cancelled);

      await expect(
        recordPrOpened(
          deps(prClient(new Error("aborted")).factory),
          { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
          aborted.signal,
        ),
      ).rejects.toBe(cancelled);
      expect((await row(taskId)).status).toBe("pushed");
      expect(await owed()).toEqual([`pushed-${taskId}`]);
    },
  );

  it("an attempt aborted while it looked the identity up records no failure for a miss", async () => {
    const taskId = await pushedTask();
    const controller = new AbortController();
    const cancelled = new CancelledFailure("TIMED_OUT");
    const secretsStore = identitySecrets();
    secretsStore.getSecret.mockImplementation(async () => {
      controller.abort(cancelled);
      return undefined;
    });

    await expect(
      recordPrOpened(
        { ...deps(prClient({ number: 9, sha: SHA }).factory), secretsStore },
        { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
        controller.signal,
      ),
    ).rejects.toBe(cancelled);
    expect((await row(taskId)).status).toBe("pushed");
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });

  it("an attempt aborted as GitHub answers with another head records no failure", async () => {
    const taskId = await pushedTask();
    const controller = new AbortController();
    const cancelled = new CancelledFailure("TIMED_OUT");
    const client = prClient({ number: 9, sha: "c".repeat(40) });
    const answered = client.get({ request: { signal: controller.signal } });
    client.get.mockImplementation(async () => {
      controller.abort(cancelled);
      return answered;
    });

    await expect(
      recordPrOpened(
        deps(client.factory),
        { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
        controller.signal,
      ),
    ).rejects.toBe(cancelled);
    expect((await row(taskId)).status).toBe("pushed");
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });

  it("an attempt past its own deadline records no failure, though nothing cancelled it", async () => {
    const taskId = await pushedTask();
    const secretsStore = identitySecrets();
    secretsStore.getSecret.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return undefined;
    });

    await expect(
      recordPrOpened(
        {
          ...deps(prClient({ number: 9, sha: SHA }).factory),
          secretsStore,
          recordPrOpenedDeadlineMs: 20,
        },
        { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
        LIVE,
      ),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect((await row(taskId)).status).toBe("pushed");
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });

  it("an attempt aborted as the PR reads attaches nothing", async () => {
    const taskId = await pushedTask();
    const controller = new AbortController();
    const cancelled = new CancelledFailure("TIMED_OUT");
    const client = prClient({ number: 9, sha: SHA });
    const answered = client.get({ request: { signal: controller.signal } });
    client.get.mockImplementation(async () => {
      controller.abort(cancelled);
      return answered;
    });

    await expect(
      recordPrOpened(
        deps(client.factory),
        { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
        controller.signal,
      ),
    ).rejects.toBe(cancelled);
    const task = await row(taskId);
    expect(task.status).toBe("pushed");
    expect(task.prMetadata).toBeNull();
  });

  it("fails the task pr_open_failed when the PR cannot be read, without retrying a 404", async () => {
    const taskId = await pushedTask();
    const client = prClient(requestError(404, "Not Found"));

    const recorded = await recordPrOpened(
      deps(client.factory),
      {
        taskId,
        token: TOKEN,
        prNumber: 9,
        branchSha: SHA,
      },
      LIVE,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "pr_open_failed" });
    expect((await row(taskId)).failureDetail).toContain("PR #9 could not be read");
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  it("reads the PR again after a 502 and records it", async () => {
    const taskId = await pushedTask();
    const client = prClient(requestError(502, "Bad Gateway"), { number: 9, sha: SHA });

    const recorded = await recordPrOpened(
      deps(client.factory),
      {
        taskId,
        token: TOKEN,
        prNumber: 9,
        branchSha: SHA,
      },
      LIVE,
    );

    expect(expectOk(recorded)).toBe("advanced");
    expect((await row(taskId)).status).toBe("pr_open");
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it("reads the PR again after a read hangs to its request deadline", async () => {
    const taskId = await pushedTask();
    const client = prClient({ number: 9, sha: SHA });
    const answer = client.get.getMockImplementation();
    client.get.mockImplementationOnce(
      (params: { request: { signal: AbortSignal } }) =>
        new Promise((_, reject) =>
          params.request.signal.addEventListener("abort", () =>
            reject(params.request.signal.reason),
          ),
        ),
    );
    if (answer !== undefined) client.get.mockImplementationOnce(answer);

    const recorded = await recordPrOpened(
      { ...deps(client.factory), githubRequestTimeoutMs: 50 },
      { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
      AbortSignal.timeout(5_000),
    );

    expect(expectOk(recorded)).toBe("advanced");
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it("reads the PR again after a success whose body did not arrive", async () => {
    const taskId = await pushedTask();
    const client = prClient({ number: 9, sha: SHA });
    // Octokit's answer to a JSON body whose read failed.
    client.get.mockResolvedValueOnce({ status: 200, data: "" });

    const recorded = await recordPrOpened(
      deps(client.factory),
      { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
      LIVE,
    );

    expect(expectOk(recorded)).toBe("advanced");
    expect(client.get).toHaveBeenCalledTimes(2);
    expect((await row(taskId)).prMetadata?.number).toBe(9);
  });

  it("reads the PR again after a success with a field the store would refuse", async () => {
    const taskId = await pushedTask();
    const client = prClient({ number: 9, sha: SHA });
    client.get.mockResolvedValueOnce({
      data: {
        number: 9,
        html_url: "https://github.com/example/fixture/pull/9",
        created_at: "",
        head: { sha: SHA },
      },
    });

    const recorded = await recordPrOpened(
      deps(client.factory),
      { taskId, token: TOKEN, prNumber: 9, branchSha: SHA },
      LIVE,
    );

    expect(expectOk(recorded)).toBe("advanced");
    expect(client.get).toHaveBeenCalledTimes(2);
    expect((await row(taskId)).prMetadata?.openedAt).toBe("2026-12-21T10:00:00Z");
  });

  it("fits its requests in the activities' timeouts", () => {
    // Lookup, create and the adopting lookup.
    expect(3 * GITHUB_REQUEST_TIMEOUT_MS).toBeLessThan(OPEN_PULL_REQUEST_TIMEOUT_MS);
    // The last read starts inside the window and runs to its deadline at most.
    expect(READ_RETRY_WINDOW_MS + GITHUB_REQUEST_TIMEOUT_MS).toBeLessThan(
      RECORD_PR_OPENED_DEADLINE_MS,
    );
    // An attempt gives up before the server starts the next one.
    expect(RECORD_PR_OPENED_DEADLINE_MS).toBeLessThan(RECORD_PR_OPENED_TIMEOUT_MS);
    // A retry can start after a read hung to its deadline.
    expect(READ_RETRY_WINDOW_MS).toBeGreaterThan(GITHUB_REQUEST_TIMEOUT_MS);
  });

  it("fails a task that holds another PR, naming the held one", async () => {
    const taskId = await pushedTask();
    await tx((trx) => store.attachTaskPr(trx, taskId, PARKED_PR_METADATA));

    const recorded = await recordPrOpened(
      deps(prClient({ number: 9, sha: SHA }).factory),
      {
        taskId,
        token: TOKEN,
        prNumber: 9,
        branchSha: SHA,
      },
      LIVE,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "pr_open_failed" });
    const task = await row(taskId);
    expect(task.failureDetail).toBe(
      `PR #${PARKED_PR_METADATA.number} is attached; #9 not recorded`,
    );
    expect(task.prMetadata?.number).toBe(PARKED_PR_METADATA.number);
    expect(await owed()).toEqual([`pushed-${taskId}`, `task-failed-${taskId}`]);
  });

  it("keeps the PR on a task cancelled after the push, advancing nothing", async () => {
    const taskId = await pushedTask();
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    const recorded = await recordPrOpened(
      deps(prClient({ number: 9, sha: SHA }).factory),
      {
        taskId,
        token: TOKEN,
        prNumber: 9,
        branchSha: SHA,
      },
      LIVE,
    );

    expect(recorded._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    const task = await row(taskId);
    expect(task.status).toBe("cancelled");
    expect(task.prMetadata?.number).toBe(9);
    expect(await owed()).toEqual([`pushed-${taskId}`]);
  });
});

describe("commitAndPush", () => {
  /** The run's live container, answering each git command by its subcommand. */
  function container(answers: Partial<Record<string, { stdout?: string; exitCode?: number }>>) {
    const commands: string[][] = [];
    const fake = fakeCodingSandbox(async (cmd) => {
      commands.push([...cmd]);
      const sub = cmd.find((arg) => ["status", "add", "commit", "push", "rev-parse"].includes(arg));
      return fakeExecHandle(answers[sub ?? ""] ?? {});
    });
    fake.setResumable(true);
    return {
      fake,
      commands,
      deps: {
        ...writeDeps(),
        sandbox: fake.sandbox,
        secretsStore: identitySecrets(),
        askpassBaseDir: "/askpass",
      },
    };
  }

  it("commits a dirty tree as the identity and publishes the pushed sha", async () => {
    const taskId = await verifyingTask(TOKEN);
    const c = container({ status: { stdout: " M a.ts\n" }, "rev-parse": { stdout: `${SHA}\n` } });

    const pushed = await commitAndPush(c.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(expectOk(pushed)).toEqual({ branchSha: SHA });
    const commit = expectDefined(
      c.commands.find((cmd) => cmd.includes("commit")),
      "the commit",
    );
    expect(commit).toContain("user.name=cogmo-bot");
    expect(commit.at(-1)).toBe("a task the previous release started");
    expect(c.commands.find((cmd) => cmd.includes("push"))).toContain("cogmo/t");
  });

  it("publishes HEAD for a clean tree, a re-run of a pushed task", async () => {
    const taskId = await verifyingTask(TOKEN);
    const c = container({ "rev-parse": { stdout: `${SHA}\n` } });

    const pushed = await commitAndPush(c.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(expectOk(pushed)).toEqual({ branchSha: SHA });
    expect(c.commands.some((cmd) => cmd.includes("commit"))).toBe(false);
  });

  it("throws on a HEAD that does not read as a sha, publishing nothing", async () => {
    const taskId = await verifyingTask(TOKEN);
    const c = container({ "rev-parse": { stdout: "\n" } });

    await expect(
      commitAndPush(c.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS),
    ).rejects.toThrow(/rev-parse HEAD failed/);
  });

  it.each([
    {
      output: "remote: Invalid username or password.\nfatal: Authentication failed",
      reason: "auth_failed",
    },
    { output: " ! [rejected] cogmo/t -> cogmo/t (non-fast-forward)", reason: "branch_conflict" },
    { output: "fatal: unable to access: Could not resolve host", reason: "push_failed" },
  ] as const)("a refused push fails the task $reason", async ({ output, reason }) => {
    const taskId = await verifyingTask(TOKEN);
    const c = container({ push: { stdout: output, exitCode: 1 } });

    const pushed = await commitAndPush(c.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(pushed._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason });
    expect((await row(taskId)).failureReason).toBe(reason);
  });

  it("a container this process did not start fails the task sandbox_not_released", async () => {
    const taskId = await verifyingTask(TOKEN);
    const c = container({});
    c.fake.setResumable(false);

    const pushed = await commitAndPush(c.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(pushed._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(c.commands).toEqual([]);
  });

  it("a missing GitHub identity fails the task credentials_unavailable before any git", async () => {
    const taskId = await verifyingTask(TOKEN);
    const c = container({});
    c.deps.secretsStore.getSecret.mockResolvedValue(undefined);

    const pushed = await commitAndPush(c.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(pushed._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
    expect(c.commands).toEqual([]);
  });
});
