import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { createCodingService, type DelegatingTurn } from "./service.js";
import { DrizzleCodingStore } from "./store/index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleCodingStore;
let agentStore: DrizzleAgentStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleCodingStore();
  agentStore = new DrizzleAgentStore();
});

// A real conversation per test for `coding_tasks.conversation_id`'s FK —
// reset because afterEach truncates everything.
let conversationId: string;
let profileId: string;
beforeEach(async () => {
  const user = await tx((trx) => agentStore.createUser(trx));
  const profile = await tx((trx) =>
    agentStore
      .createProfile(trx, {
        userId: user.id,
        name: "default",
        basePrompt: "p",
        model: "test-model",
        toolSet: [],
      })
      .then(expectOk),
  );
  const conv = await tx((trx) =>
    agentStore.createConversation(trx, { userId: user.id, profileId: profile.id, isPrivate: true }),
  );
  conversationId = conv.id;
  profileId = profile.id;
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const owedEvents = new DrizzleOwedEventStore();

function fakeRelay() {
  return { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) };
}

/** The turn that delegates, holding words of the class `work`. */
function turn(): DelegatingTurn {
  return {
    conversationId,
    profileId,
    spokenOrigin: async () => ({ kind: "class", name: "work" }),
  };
}

function service(relay = fakeRelay(), sandboxAvailable = true) {
  return createCodingService(
    { runInTx: tx, codingStore: store, owedEvents, relay, sandboxAvailable },
    turn(),
  );
}

/** Settle every pending row, as the relay does once it has published them. */
async function settleAll(): Promise<void> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  await tx((trx) =>
    owedEvents.settle(
      trx,
      due.map((d) => (d.kind === "parsed" ? d.row.id : d.id)),
    ),
  );
}

/** The event ids owed and still pending. */
async function owedIds(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return due.map((d) => (d.kind === "parsed" ? d.row.eventId : d.eventId));
}

async function seedRepo(name = "cogmo", maxConcurrentTasks = 1): Promise<string> {
  const row = await tx((trx) =>
    store
      .insertRepo(trx, {
        name,
        localPath: `/var/lib/cogmo/repos/${name}`,
        defaultBranch: "main",
        remoteUrl: `git@github.com:user/${name}.git`,
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "pnpm test",
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 200_000,
        taskWallTimeSeconds: 1800,
        maxConcurrentTasks,
      })
      .then(expectOk),
  );
  return row.id;
}

describe("createCodingService", () => {
  it("keeps the profile that delegated, and whose words the goal holds", async () => {
    await seedRepo("cogmo");

    await service().delegate({ goal: "x".repeat(20), repoName: "cogmo" });

    const tasks = await tx((trx) => store.listTasksForConversation(trx, conversationId));
    expect(tasks).toEqual([expect.objectContaining({ profileId, origin: "profile_class:work" })]);
  });

  it("inserts a queued task with its start owed, and wakes the relay", async () => {
    const repoId = await seedRepo("cogmo");
    const relay = fakeRelay();

    const result = await service(relay).delegate({ goal: "x".repeat(20), repoName: "cogmo" });

    expect(result.status).toBe("queued");
    const taskId = expectDefined(result.taskId, "taskId");
    const inserted = await tx((trx) => store.getTask(trx, taskId));
    expect(inserted?.repoId).toBe(repoId);
    expect(inserted?.conversationId).toBe(conversationId);
    expect(inserted?.status).toBe("queued");
    expect(inserted?.triggerSource).toBe("user");

    expect(await owedIds()).toEqual([`task-start-${taskId}`]);
    expect(relay.wake).toHaveBeenCalledTimes(1);
  });

  it("rejects when sandbox is unavailable — no task inserted, nothing owed", async () => {
    await seedRepo("cogmo");
    const relay = fakeRelay();

    const result = await service(relay, false).delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
    });

    expect(result).toEqual({
      taskId: null,
      status: "rejected",
      reason: expect.stringMatching(/sandbox module is not initialized/),
    });
    expect(await owedIds()).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it.each([
    ["ghost", /Repo not registered: ghost/],
    ["skills", /Skills repo isn't configured yet/],
  ])("rejects when the repo %s is not registered", async (repoName, reason) => {
    const result = await service().delegate({ goal: "x".repeat(20), repoName });

    expect(result).toEqual({
      taskId: null,
      status: "rejected",
      reason: expect.stringMatching(reason),
    });
    expect(await owedIds()).toEqual([]);
  });

  it("rejects when the repo has reached its concurrency cap", async () => {
    const repoId = await seedRepo("cogmo", 1);
    await tx((trx) =>
      store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
    );
    const relay = fakeRelay();

    const result = await service(relay).delegate({ goal: "x".repeat(20), repoName: "cogmo" });

    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") throw new Error("type guard");
    expect(result.taskId).toBeNull();
    expect(result.reason).toMatch(/active task/);
    expect(result.reason).toMatch(/limit 1/);
    expect(await owedIds()).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("rolls the task back with its owed start when the record throws", async () => {
    // The task and its start share one transaction, so a queued row never
    // exists without the event that drives it.
    await seedRepo("cogmo");
    const failing = {
      record: vi.fn().mockRejectedValue(new Error("owed record failed")),
    };
    const svc = createCodingService(
      {
        runInTx: tx,
        codingStore: store,
        owedEvents: failing,
        relay: fakeRelay(),
        sandboxAvailable: true,
      },
      turn(),
    );

    await expect(svc.delegate({ goal: "x".repeat(20), repoName: "cogmo" })).rejects.toThrow(
      /owed record failed/,
    );
    expect(await tx((trx) => store.listTasksForConversation(trx, conversationId))).toEqual([]);
  });

  it("recovers the original task when a keyed submission is retried, owing its start once", async () => {
    // `delegate` runs inside the tool's activity, so a death between the
    // row committing and the activity's result being recorded can re-run the body.
    await seedRepo("cogmo", 1);
    const relay = fakeRelay();
    const svc = service(relay);
    const key = "delegate_coding:inbound-1:i1:p0";

    const first = await svc.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });
    const retry = await svc.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });

    expect(retry.taskId).toBe(first.taskId);
    expect(retry.status).toBe("recovered");
    expect(await tx((trx) => store.listTasksForConversation(trx, conversationId))).toHaveLength(1);
    // A queued recovery owes the start again; the id lands it on one row.
    expect(await owedIds()).toEqual([`task-start-${first.taskId}`]);
    expect(relay.wake).toHaveBeenCalledTimes(2);
  });

  it("owes the start of a recovered queued task whose start was never owed", async () => {
    // A row staged directly, with no owed start beside it.
    await seedRepo("cogmo", 1);
    const repoId = await tx((trx) => store.getRepoByName(trx, "cogmo")).then(
      (r) => expectDefined(r, "repo").id,
    );
    const key = "delegate_coding:inbound-5:deadbeefdeadbeef";
    const stranded = await tx((trx) =>
      store.insertOrRecoverTask(trx, {
        repoId,
        conversationId,
        goal: "x".repeat(20),
        triggerSource: "user",
        backend: "claude",
        idempotencyKey: key,
      }),
    );

    const retry = await service().delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });

    expect(retry).toEqual({ taskId: stranded.row.id, status: "recovered", priorStatus: "queued" });
    expect(await owedIds()).toEqual([`task-start-${stranded.row.id}`]);
  });

  it("recovers rather than tripping the concurrency cap on retry", async () => {
    // The retry's own task counts against `maxConcurrentTasks`, so a
    // recovery check placed after the admission count would reject it.
    await seedRepo("cogmo", 1);
    const svc = service();
    const key = "delegate_coding:inbound-2:i1:p0";

    const first = await svc.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });
    const retry = await svc.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });

    expect(retry.status).toBe("recovered");
    expect(retry.taskId).toBe(first.taskId);
  });

  it("reports a recovered task's real status and owes nothing for a terminal one", async () => {
    await seedRepo("cogmo", 2);
    const key = "delegate_coding:inbound-6:i1:p0";
    const first = await service().delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });
    const taskId = expectDefined(first.taskId, "first taskId");
    await tx((trx) =>
      store.failTaskIfNonTerminal(trx, taskId, { reason: "unexpected_error", detail: "boom" }),
    );
    await settleAll();
    const relay = fakeRelay();

    const retry = await service(relay).delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });

    expect(retry).toEqual({ taskId, status: "recovered", priorStatus: "failed" });
    expect(await owedIds()).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("owes nothing for a recovered task already started", async () => {
    await seedRepo("cogmo", 2);
    const key = "delegate_coding:inbound-7:i1:p0";
    const first = await service().delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });
    const taskId = expectDefined(first.taskId, "first taskId");
    await tx((trx) => store.transitionTaskStatus(trx, taskId, "queued", "planning"));
    await settleAll();
    const relay = fakeRelay();

    const retry = await service(relay).delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: key,
    });

    expect(retry).toEqual({ taskId, status: "recovered", priorStatus: "planning" });
    expect(await owedIds()).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("keeps distinct submissions distinct — different keys, different tasks", async () => {
    await seedRepo("cogmo", 5);
    const svc = service();

    const a = await svc.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: "delegate_coding:inbound-3:i1:p0",
    });
    const b = await svc.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
      idempotencyKey: "delegate_coding:inbound-4:i1:p0",
    });

    expect(b.taskId).not.toBe(a.taskId);
    expect(await tx((trx) => store.listTasksForConversation(trx, conversationId))).toHaveLength(2);
  });

  it("admits a second task when the cap allows it", async () => {
    const repoId = await seedRepo("cogmo", 2);
    await tx((trx) =>
      store.insertTask(trx, { repoId, goal: "first", triggerSource: "user", backend: "claude" }),
    );

    const result = await service().delegate({ goal: "x".repeat(20), repoName: "cogmo" });
    expect(result.status).toBe("queued");
    expect(await owedIds()).toHaveLength(1);
  });
});
