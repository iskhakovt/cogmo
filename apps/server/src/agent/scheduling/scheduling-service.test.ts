import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { MemoryProvider } from "../../memory/provider.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { FileWorkspace } from "../files.js";
import { DrizzleAgentStore } from "../store/index.js";
import { buildTurnService } from "../turn-service.js";
import {
  createSchedulingService,
  DEFAULT_SCHEDULED_TASK_CAP,
  type SchedulingService,
} from "./scheduling-service.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleAgentStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleAgentStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const anyone = {
  spokenOrigin: async () => ({ kind: "unclassed" as const }),
  mayBeShown: () => true,
};

async function seed(
  taskCap?: number,
): Promise<{ userId: string; profileId: string; service: SchedulingService }> {
  const userId = (await tx((trx) => store.createUser(trx))).id;
  const profileId = (
    await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: "test",
          basePrompt: "p",
          model: "m",
          toolSet: [],
        })
        .then(expectOk),
    )
  ).id;
  const service = createSchedulingService({
    runInTx: tx,
    agentStore: store,
    userId,
    profileId,
    profilePrivate: false,
    ...anyone,
    defaultTimezone: "UTC",
    ...(taskCap !== undefined && { taskCap }),
  });
  return { userId, profileId, service };
}

describe("SchedulingService.create — recurring", () => {
  it("validates, computes nextRunAt, persists, returns id + nextRunAt", async () => {
    const { service } = await seed();
    const result = await service.create({
      kind: "recurring",
      cron: "0 9 * * *",
      prompt: "morning briefing",
    });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error("unreachable");
    expect(result.value.id).toBeDefined();
    // 09:00 UTC tomorrow at the earliest — `nextRunAt` is strictly in the future.
    expect(result.value.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("returns structured validation error on bad cron (no DB write)", async () => {
    const { userId, service } = await seed();
    const result = await service.create({
      kind: "recurring",
      cron: "99 * * * *",
      prompt: "x",
    });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.kind).toBe("validation");
    expect(result.error).toMatchObject({ kind: "validation", cause: { kind: "malformed" } });

    // No row was persisted — the validation gate ran before the DB write.
    const list = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(list).toEqual([]);
  });

  it("returns structured validation error on bad timezone", async () => {
    const { service } = await seed();
    const result = await service.create({
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "Atlantis/Capital",
      prompt: "x",
    });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error).toMatchObject({
      kind: "validation",
      cause: { kind: "invalid_timezone", timezone: "Atlantis/Capital" },
    });
  });

  it("defaults timezone to the service's defaultTimezone when omitted", async () => {
    const { userId, service } = await seed();
    await service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "x" });
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(rows[0]?.timezone).toBe("UTC");
  });

  it("honours an explicit timezone over the default", async () => {
    const { userId, service } = await seed();
    await service.create({
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "Europe/London",
      prompt: "x",
    });
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(rows[0]?.timezone).toBe("Europe/London");
  });

  it("defaults lateness to next_occurrence", async () => {
    const { userId, service } = await seed();
    await service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "x" });
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(rows[0]?.lateness).toEqual({ kind: "next_occurrence" });
  });

  it("stores the lateness asked for", async () => {
    const { userId, service } = await seed();
    await service.create({
      kind: "recurring",
      cron: "0 9 * * *",
      lateness: { kind: "grace", seconds: 900 },
      prompt: "x",
    });
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(rows[0]?.lateness).toEqual({ kind: "grace", seconds: 900 });
  });

  it("refuses a grace outside five minutes to a year as a value, writing nothing", async () => {
    const { userId, service } = await seed();
    for (const seconds of [299, 31_536_001, 600.5]) {
      const result = await service.create({
        kind: "recurring",
        cron: "0 9 * * *",
        lateness: { kind: "grace", seconds },
        prompt: "x",
      });
      expect(result._unsafeUnwrapErr()).toEqual({
        kind: "invalid_grace",
        seconds,
        minSeconds: 300,
        maxSeconds: 31_536_000,
      });
    }
    expect(await tx((trx) => store.listScheduledTasks(trx, userId))).toEqual([]);
  });
});

describe("SchedulingService.create — one_off", () => {
  it("persists an ISO-8601-with-Z runAt", async () => {
    const { userId, service } = await seed();
    // Pick a future instant. Must be in the future per the runAt guard.
    const future = new Date(Date.now() + 60_000).toISOString();
    const result = await service.create({
      kind: "one_off",
      runAt: future,
      prompt: "remind",
    });
    expect(result.isOk()).toBe(true);
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(rows[0]?.kind).toBe("one_off");
    expect(rows[0]?.cron).toBeNull();
    expect(rows[0]?.nextRunAt.toISOString()).toBe(future);
  });

  it("rejects ISO without timezone marker (ambiguous)", async () => {
    const { service } = await seed();
    const result = await service.create({
      kind: "one_off",
      runAt: "2099-06-01T15:00:00",
      prompt: "x",
    });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error).toMatchObject({
      kind: "invalid_run_at",
      runAt: "2099-06-01T15:00:00",
    });
  });

  it("rejects a runAt in the past", async () => {
    const { service } = await seed();
    const result = await service.create({
      kind: "one_off",
      runAt: "2020-01-01T00:00:00Z",
      prompt: "x",
    });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.kind).toBe("invalid_run_at");
  });

  it("rejects an unparseable runAt", async () => {
    const { service } = await seed();
    const result = await service.create({
      kind: "one_off",
      runAt: "nope-not-a-date-Z",
      prompt: "x",
    });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.kind).toBe("invalid_run_at");
  });

  it("rejects a runAt whose UTC instant falls past the year 9999", async () => {
    const { service } = await seed();
    // 10000-01-01T00:30Z in UTC: no four-digit ISO instant, which the fire's event requires.
    const runAt = "9999-12-31T23:30:00-01:00";
    const result = await service.create({ kind: "one_off", runAt, prompt: "x" });

    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "invalid_run_at", runAt });
  });

  it("defaults a one-off's lateness to none, and stores a grace asked for", async () => {
    const { userId, service } = await seed();
    await service.create({
      kind: "one_off",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      prompt: "none",
    });
    await service.create({
      kind: "one_off",
      runAt: new Date(Date.now() + 120_000).toISOString(),
      prompt: "grace",
      lateness: { kind: "grace", seconds: 1800 },
    });
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(Object.fromEntries(rows.map((row) => [row.prompt, row.lateness]))).toEqual({
      none: { kind: "none" },
      grace: { kind: "grace", seconds: 1800 },
    });
  });
});

describe("SchedulingService.create — cap enforcement", () => {
  it("rejects when the user is at the cap", async () => {
    const { userId, profileId } = await seed();
    // Use a small cap to keep the test fast.
    const service = createSchedulingService({
      runInTx: tx,
      agentStore: store,
      userId,
      profileId,
      profilePrivate: false,
      ...anyone,
      defaultTimezone: "UTC",
      taskCap: 2,
    });

    expect(
      (await service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "a" })).isOk(),
    ).toBe(true);
    expect(
      (await service.create({ kind: "recurring", cron: "0 10 * * *", prompt: "b" })).isOk(),
    ).toBe(true);

    const result = await service.create({ kind: "recurring", cron: "0 11 * * *", prompt: "c" });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error).toEqual({ kind: "task_cap_exceeded", limit: 2, current: 2 });

    // Confirm the cap is enforced — only 2 rows in the DB.
    const rows = await tx((trx) => store.listScheduledTasks(trx, userId));
    expect(rows).toHaveLength(2);
  });

  it("counts disabled rows toward the cap (no graveyard bypass)", async () => {
    const { userId, profileId } = await seed();
    const service = createSchedulingService({
      runInTx: tx,
      agentStore: store,
      userId,
      profileId,
      profilePrivate: false,
      ...anyone,
      defaultTimezone: "UTC",
      taskCap: 1,
    });
    const first = await service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "a" });
    expect(first.isOk()).toBe(true);
    if (first.isErr()) throw new Error("unreachable");
    // Disable the first row.
    await tx((trx) => store.disableScheduledTask(trx, first.value.id));
    // Try to add another — should still hit the cap, even though the first is disabled.
    const second = await service.create({ kind: "recurring", cron: "0 10 * * *", prompt: "b" });
    expect(second.isErr()).toBe(true);
  });

  it("default cap exposed as constant", () => {
    expect(DEFAULT_SCHEDULED_TASK_CAP).toBe(200);
  });
});

describe("SchedulingService.list", () => {
  it("returns user's own tasks newest-first", async () => {
    const { service } = await seed();
    // Seed two tasks via the service so summaries match exactly.
    const a = await service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "a" });
    const b = await service.create({ kind: "recurring", cron: "0 10 * * *", prompt: "b" });
    if (a.isErr() || b.isErr()) throw new Error("setup failed");

    const list = await service.list();
    expect(list).toHaveLength(2);
    // Newest-first per the underlying store contract.
    expect(list[0]?.id).toBe(b.value.id);
    expect(list[1]?.id).toBe(a.value.id);
    expect(list[0]?.prompt).toBe("b");
    expect(list[0]?.timezone).toBe("UTC");
    expect(list[0]?.enabled).toBe(true);
    // `ScheduledTaskSummary` deliberately omits `userId` at the type
    // level — the absence is enforced by TS, no runtime assertion needed.
  });

  it("does NOT include other users' tasks", async () => {
    const a = await seed();
    const b = await seed();
    await a.service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "a-prompt" });
    await b.service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "b-prompt" });

    const aList = await a.service.list();
    const bList = await b.service.list();
    expect(aList).toHaveLength(1);
    expect(bList).toHaveLength(1);
    expect(aList[0]?.prompt).toBe("a-prompt");
    expect(bList[0]?.prompt).toBe("b-prompt");
  });

  it("returns an empty array when the user has no tasks", async () => {
    const { service } = await seed();
    expect(await service.list()).toEqual([]);
  });
});

describe("SchedulingService.remove", () => {
  it("deletes a task the user owns", async () => {
    const { service } = await seed();
    const create = await service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "x" });
    if (create.isErr()) throw new Error("setup failed");

    const result = await service.remove(create.value.id);
    expect(result.isOk()).toBe(true);

    const list = await service.list();
    expect(list).toEqual([]);
  });

  it("returns not_found for an unknown id", async () => {
    const { service } = await seed();
    const result = await service.remove("00000000-0000-7000-8000-000000000000");
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error).toEqual({
      kind: "not_found",
      id: "00000000-0000-7000-8000-000000000000",
    });
  });

  it("refuses to delete another user's task (returns not_found, not unauthorized)", async () => {
    const a = await seed();
    const b = await seed();
    const create = await a.service.create({ kind: "recurring", cron: "0 9 * * *", prompt: "x" });
    if (create.isErr()) throw new Error("setup failed");

    // User B tries to delete user A's task.
    const result = await b.service.remove(create.value.id);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    // Surface "not_found" rather than "unauthorized" — don't leak the
    // existence of other users' tasks to a probing client.
    expect(result.error.kind).toBe("not_found");

    // Sanity: the row still exists for user A.
    expect(await a.service.list()).toHaveLength(1);
  });
});

describe("SchedulingService — a private profile's tasks", () => {
  it("are its own to list and remove, and another profile sees none", async () => {
    const { userId, service } = await seed();
    const other = await tx((trx) =>
      store
        .createProfile(trx, { userId, name: "mail", basePrompt: "p", model: "m", toolSet: [] })
        .then(expectOk),
    );
    const mailService = (profilePrivate: boolean) =>
      createSchedulingService({
        runInTx: tx,
        agentStore: store,
        userId,
        profileId: other.id,
        profilePrivate,
        ...anyone,
        defaultTimezone: "UTC",
      });
    const before = mailService(false);
    const cron = { kind: "recurring", cron: "0 9 * * *" } as const;
    const own = expectOk(await service.create({ ...cron, prompt: "standup" }));
    const hidden = expectOk(await before.create({ ...cron, prompt: "read the inbox" }));
    expect(await service.list()).toHaveLength(2);

    await tx((trx) => store.markProfilePrivate(trx, other.id));

    expect((await service.list()).map((t) => t.id)).toEqual([own.id]);
    expect((await service.remove(hidden.id))._unsafeUnwrapErr()).toEqual({
      kind: "not_found",
      id: hidden.id,
    });
    // A call that read the profile before the mark is a shared profile's.
    expect((await before.list()).map((t) => t.id)).toEqual([own.id]);
    expect((await before.remove(hidden.id)).isErr()).toBe(true);
    const mail = mailService(true);
    expect((await mail.list()).map((t) => t.id).toSorted()).toEqual([own.id, hidden.id].toSorted());
    expect((await mail.remove(hidden.id)).isOk()).toBe(true);
  });
});

describe("SchedulingService — a task made under a restricted class", () => {
  /** The scheduling service a turn of `profileId` gets, as the turn builds it. */
  async function schedulingOf(userId: string, profileId: string): Promise<SchedulingService> {
    const service = await buildTurnService(
      {
        runInTx: tx,
        agentStore: store,
        memory: mock<MemoryProvider>(),
        fileWorkspace: mock<FileWorkspace>(),
      },
      {
        conversationId: null,
        userId,
        profile: await tx((trx) => store.getProfile(trx, profileId)),
        userMessageId: null,
        coreMemoryScope: { kind: "unclassed" },
        coding: undefined,
        skills: undefined,
        scheduling: (access) =>
          createSchedulingService({
            runInTx: tx,
            agentStore: store,
            userId,
            profileId,
            profilePrivate: false,
            ...access,
            defaultTimezone: "UTC",
          }),
        pipelines: undefined,
        retainWriter: tx,
      },
    );
    return expectDefined(service.scheduling, "scheduling");
  }

  it("stays with its class once its profile left it: listed and removed only by who may read it", async () => {
    const { userId, profileId } = await seed();
    const insiderId = await tx(async (trx) => {
      expectOk(await store.createProfileClass(trx, { userId, name: "sealed", description: "d" }));
      await store.setProfileClassRestricted(trx, userId, "sealed", true);
      expectOk(await store.setProfileClass(trx, profileId, "sealed"));
      const insider = expectOk(
        await store.createProfile(trx, {
          userId,
          name: "insider",
          basePrompt: "p",
          model: "m",
          toolSet: [],
        }),
      );
      expectOk(await store.setProfileClass(trx, insider.id, "sealed"));
      return insider.id;
    });
    const cron = { kind: "recurring", cron: "0 9 * * *" } as const;
    const maker = await schedulingOf(userId, profileId);
    const sealed = expectOk(await maker.create({ ...cron, prompt: "a sealed plan" }));
    await tx(async (trx) => expectOk(await store.setProfileClass(trx, profileId, null)));

    const outsider = await schedulingOf(userId, profileId);
    const open = expectOk(await outsider.create({ ...cron, prompt: "standup" }));
    expect((await outsider.list()).map((t) => t.id)).toEqual([open.id]);
    expect((await outsider.remove(sealed.id))._unsafeUnwrapErr()).toEqual({
      kind: "not_found",
      id: sealed.id,
    });

    const insider = await schedulingOf(userId, insiderId);
    expect((await insider.list()).map((t) => t.id)).toEqual([open.id, sealed.id]);
    expectOk(await insider.remove(sealed.id));
    expect((await insider.list()).map((t) => t.id)).toEqual([open.id]);
  });
});

describe("SchedulingService.create — idempotency key", () => {
  const ONE_OFF = { kind: "one_off" as const, runAt: "2099-06-01T15:00:00Z", prompt: "p" };

  it("recovers the original schedule on a keyed retry instead of scheduling twice", async () => {
    // A duplicate schedule is the worst duplicate on the durable-tool list:
    // it fires on every tick from then on, and only `remove_task` stops it.
    const { userId, service } = await seed();
    const key = "schedule_task:inbound-1:i1:p0:deadbeefdeadbeef";
    const first = await service.create(ONE_OFF, key);
    const retry = await service.create(ONE_OFF, key);

    if (!first.isOk() || !retry.isOk()) throw new Error("expected both to succeed");
    expect(retry.value.id).toBe(first.value.id);
    expect(
      await tx((trx) => store.listScheduledTasks(trx, userId, { includeDisabled: true })),
    ).toHaveLength(1);
  });

  it("recovers rather than tripping the cap on a keyed retry", async () => {
    // The row a retry recovers counts toward `taskCap`, so a cap check ahead
    // of the recovery reports failure for a schedule that already exists.
    const { service } = await seed(1);
    const key = "schedule_task:inbound-2:i1:p0:cafecafecafecafe";
    const first = await service.create(ONE_OFF, key);
    const retry = await service.create(ONE_OFF, key);

    if (!first.isOk()) throw new Error("expected the first create to succeed");
    if (!retry.isOk()) throw new Error("expected the keyed retry to recover, not hit the cap");
    expect(retry.value.id).toBe(first.value.id);
  });

  it("keeps unkeyed creates distinct", async () => {
    // Postgres treats nulls as not-equal under the unique constraint, so the
    // wizard and CLI paths are unaffected by the column existing.
    const { service } = await seed(5);
    const a = await service.create(ONE_OFF);
    const b = await service.create(ONE_OFF);
    if (!a.isOk() || !b.isOk()) throw new Error("expected both to succeed");
    expect(b.value.id).not.toBe(a.value.id);
  });
});
