import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitCodingTask } from "./admit-coding-task.js";
import { type CodingRepoRow, DrizzleCodingStore } from "./store/index.js";

const DRAFT_ID = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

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

async function seedRepo(): Promise<CodingRepoRow> {
  return tx((trx) =>
    store
      .insertRepo(trx, {
        name: "skills",
        localPath: "/srv/skills.git",
        defaultBranch: "main",
        remoteUrl: "https://example.com/skills.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        authorRunsCode: false,
        verifyInstallCommand: null,
        taskTokenBudget: 1000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
}

/** The admission of a draft's attempt, as the draft's own transaction calls it. */
function draftAttempt(repo: CodingRepoRow, attempt: number) {
  return {
    repo,
    goal: "write the skill",
    source: { kind: "skill_draft", draftId: DRAFT_ID, seed: null },
    idempotencyKey: `skill-draft:${DRAFT_ID}:1:${attempt}`,
  } as const;
}

async function owedIds(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 10 }));
  return due.map((d) => (d.kind === "parsed" ? d.row.eventId : d.eventId));
}

async function taskCount(): Promise<number> {
  return tx((trx) => store.listTasksForCutover(trx, new Date(Date.now() + 60_000))).then(
    (tasks) => tasks.length,
  );
}

describe("admitCodingTask for a skill draft", () => {
  it("inserts a queued task naming the draft, with no conversation, its start owed", async () => {
    const repo = await seedRepo();

    const admitted = await tx((trx) =>
      admitCodingTask(trx, { store, owedEvents }, draftAttempt(repo, 1)),
    );

    assertKind(admitted, "admitted");
    expect(admitted.task).toMatchObject({
      status: "queued",
      triggerSource: "skill_draft",
      triggerRef: DRAFT_ID,
      idempotencyKey: `skill-draft:${DRAFT_ID}:1:1`,
      conversationId: null,
    });
    expect(admitted.refused).toEqual([]);
    expect(await owedIds()).toEqual([`task-start-${admitted.task.id}`]);
  });

  it("keeps the seed, its findings masked and cut to 32 KiB at a finding boundary", async () => {
    const repo = await seedRepo();
    const from = { commitSha: "a".repeat(40), path: "skills/echo" };
    // The NUL would hide the token from the masker, and Postgres refuses it.
    const token = `ghp_\u0000${"a".repeat(36)}`;
    const long = "x".repeat(20_000);
    const attempt = draftAttempt(repo, 2);

    const admitted = await tx((trx) =>
      admitCodingTask(
        trx,
        { store, owedEvents },
        {
          ...attempt,
          source: {
            ...attempt.source,
            seed: { from, findings: [`push: ${token}\ud800`, long, long] },
          },
        },
      ),
    );

    assertKind(admitted, "admitted");
    const row = await tx((trx) => store.getTask(trx, admitted.task.id));
    expect(row?.seed).toEqual({
      from,
      findings: `push: ghp_REDACTED\ufffd\n${long}\n[1 more findings]`,
    });
  });

  it("recovers the attempt's task by its key", async () => {
    const repo = await seedRepo();
    const admit = () =>
      tx((trx) => admitCodingTask(trx, { store, owedEvents }, draftAttempt(repo, 1)));

    const first = await admit();
    const again = await admit();

    assertKind(first, "admitted");
    assertKind(again, "recovered");
    expect(again.task.id).toBe(first.task.id);
    expect(await owedIds()).toEqual([`task-start-${first.task.id}`]);
  });

  it("is rejected at the repo's cap, writing nothing", async () => {
    const repo = await seedRepo();
    await tx((trx) => admitCodingTask(trx, { store, owedEvents }, draftAttempt(repo, 1)));
    const owedBefore = await owedIds();

    const second = await tx((trx) =>
      admitCodingTask(trx, { store, owedEvents }, draftAttempt(repo, 2)),
    );

    expect(second).toEqual({ kind: "rejected", active: 1 });
    expect(await taskCount()).toBe(1);
    expect(await owedIds()).toEqual(owedBefore);
  });

  it("leaves no task and no owed start when a sibling write in its transaction fails", async () => {
    const repo = await seedRepo();

    await expect(
      tx(async (trx) => {
        await admitCodingTask(trx, { store, owedEvents }, draftAttempt(repo, 1));
        await trx.execute(sql`INSERT INTO coding_tasks (repo_id) VALUES (${repo.id})`);
      }),
    ).rejects.toThrow();

    expect(await taskCount()).toBe(0);
    expect(await owedIds()).toEqual([]);
  });
});
