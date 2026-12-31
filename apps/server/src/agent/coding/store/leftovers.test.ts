import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertCodingTaskAt } from "../../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../../test/pglite.js";
import { type CodingTaskStatus, DrizzleCodingStore } from "./index.js";
import { DrizzleCodingLeftoverStore } from "./leftovers.js";

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-01T00:00:00Z");
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const tasks = new DrizzleCodingStore();
const store = new DrizzleCodingLeftoverStore();

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.close());
beforeEach(() => truncateAll(database.db));

const task = (status: CodingTaskStatus) =>
  insertCodingTaskAt(database.tx, tasks, status, {
    type: "host-path",
    branch: "cogmo/t",
    worktreePath: "/worktrees/r/t",
  });
const open = (now: Date) => database.tx((tx) => store.openForEndedTasks(tx, now));
const waiting = (endedBy: Date, limit = 10) =>
  database.tx((tx) => store.listWaiting(tx, { endedBy, limit }));
const startCheck = (id: string, now: Date) => database.tx((tx) => store.startCheck(tx, id, now));
const untold = (failingBy: Date) =>
  database.tx((tx) => store.listUntold(tx, { failingBy, limit: 10 }));

describe("DrizzleCodingLeftoverStore", () => {
  it("opens one row per ended task with a clone, whose first sighting stays", async () => {
    const ended = [await task("failed"), await task("cancelled"), await task("pr_open")];
    await task("awaiting_approval");
    await insertCodingTaskAt(database.tx, tasks, "failed", {
      type: "git-remote",
      branch: "cogmo/r",
    });

    expect(await open(at(0))).toBe(3);
    expect(await open(at(5))).toBe(0);
    expect([...(await waiting(at(0)))].sort()).toEqual([...ended].sort());
    expect(await waiting(at(-1))).toEqual([]);
  });

  it("hands out the never checked first, then the longest unchecked", async () => {
    const [a, b, c] = [await task("failed"), await task("failed"), await task("failed")];
    await open(at(0));
    await startCheck(a, at(2));
    await startCheck(b, at(1));

    expect(await waiting(at(0))).toEqual([c, b, a]);
    expect(await waiting(at(0), 1)).toEqual([c]);
  });

  it("settles a waiting row once", async () => {
    const id = await task("failed");
    await open(at(0));
    const settle = (verdict: Parameters<typeof store.settle>[2]) =>
      database.tx((tx) => store.settle(tx, id, verdict));

    expect(await settle({ status: "kept", reason: "stash" })).toBe(true);
    expect(await settle({ status: "removed" })).toBe(false);
    expect(await startCheck(id, at(1))).toBe(false);
    expect(await untold(at(0))).toEqual([
      expect.objectContaining({ taskId: id, status: "kept", reason: "stash" }),
    ]);
  });

  it("owes no news of a clone that was never there", async () => {
    const id = await task("failed");
    await open(at(0));
    await database.tx((tx) => store.settle(tx, id, { status: "gone" }));

    expect(await untold(at(30))).toEqual([]);
    expect(await database.tx((tx) => store.keepWaiting(tx, id))).toBe(false);
    expect(await database.tx((tx) => store.recordFailure(tx, id, "path"))).toBe(false);
  });

  it("owes a failing check once, again when it settles, and nothing once it recovers", async () => {
    const [lost, back] = [await task("failed"), await task("failed")];
    await open(at(0));
    await startCheck(lost, at(1));
    await startCheck(lost, at(3));
    await startCheck(back, at(1));
    await database.tx((tx) => store.keepWaiting(tx, back));

    expect(await untold(at(0))).toEqual([]);
    const news = await untold(at(1));
    expect(news).toEqual([
      expect.objectContaining({
        taskId: lost,
        status: "failing",
        since: at(1),
        reason: "interrupted",
      }),
    ]);
    // It settled between the message and the mark: the message said something else.
    await database.tx((tx) => store.settle(tx, lost, { status: "removed" }));
    await database.tx((tx) => store.markTold(tx, news, at(8)));
    const settled = await untold(at(1));
    expect(settled).toEqual([expect.objectContaining({ taskId: lost, status: "removed" })]);
    await database.tx((tx) => store.markTold(tx, settled, at(8)));
    expect(await untold(at(30))).toEqual([]);
  });
});
