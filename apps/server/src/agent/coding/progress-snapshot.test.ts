import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { insertCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase } from "../../test/pglite.js";
import { loadCodingProgressSnapshot } from "./progress-snapshot.js";
import { DrizzleCodingStore } from "./store/index.js";
import { codingRepos } from "./store/schema.js";

describe("loadCodingProgressSnapshot", () => {
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;
  const store = new DrizzleCodingStore();

  beforeAll(async () => {
    ({ db, tx, close } = await createTestDatabase());
  });
  afterAll(async () => {
    await close();
  });

  it("is null for a task that is gone", async () => {
    const gone = "019d0000-0000-7000-8000-000000000009";
    expect(await loadCodingProgressSnapshot({ runInTx: tx, store }, gone)).toBeNull();
  });

  it.each([
    { verifyCommand: "true", checked: false },
    { verifyCommand: "pnpm test", checked: true },
  ])("a repo whose command is $verifyCommand reads as checked: $checked", async (row) => {
    const taskId = await insertCodingTaskAt(tx, store, "pending_verify", {
      type: "host-path",
      branch: "cogmo/snapshot",
      worktreePath: "/worktrees/snapshot",
    });
    await db.update(codingRepos).set({ verifyCommand: row.verifyCommand });

    expect(await loadCodingProgressSnapshot({ runInTx: tx, store }, taskId)).toMatchObject({
      status: "pending_verify",
      checked: row.checked,
    });
  });
});
