import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { insertCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase } from "../../test/pglite.js";
import { createCodingLeftoverActivities } from "./leftover-activities.js";
import { DrizzleCodingStore } from "./store/index.js";
import { DrizzleCodingLeftoverStore } from "./store/leftovers.js";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.close());

function activities() {
  const leftovers = new DrizzleCodingLeftoverStore();
  const postToOwner = vi.fn(async () => true);
  const tell = { runInTx: database.tx, leftovers, postToOwner };
  return { leftovers, postToOwner, ...createCodingLeftoverActivities({ clean: null, tell }) };
}

it("has nothing due without a coding sandbox", async () => {
  const { listDueCodingLeftovers, cleanCodingLeftover } = activities();

  expect(await listDueCodingLeftovers({ limit: 20 })).toEqual([]);
  expect(await cleanCodingLeftover({ taskId: "t" })).toBe("unknown");
});

it("tells the owner once when the first attempt's result is lost", async () => {
  const { leftovers, postToOwner, tellCodingLeftovers } = activities();
  const taskId = await insertCodingTaskAt(database.tx, new DrizzleCodingStore(), "failed", {
    type: "host-path",
    branch: "cogmo/t",
    worktreePath: "/worktrees/r/t",
  });
  await database.tx(async (tx) => {
    await leftovers.openForEndedTasks(tx, new Date());
    await leftovers.settle(tx, taskId, { status: "kept", reason: "stash" });
  });

  expect(await tellCodingLeftovers()).toBe(1);
  expect(await tellCodingLeftovers()).toBe(0);
  expect(postToOwner).toHaveBeenCalledTimes(1);
});
