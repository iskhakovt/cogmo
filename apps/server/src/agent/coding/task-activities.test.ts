import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { NULL_PLAN_STREAM } from "./progress-stream.js";
import type { CodingStore } from "./store/index.js";
import { createCodingTaskStoreActivities } from "./task-activities.js";

describe("createCodingTaskStoreActivities", () => {
  it("releases a sandbox-less task's sandbox as removed, so the exit sends its notice", async () => {
    const runInTx: Transactor = vi.fn();
    const activities = createCodingTaskStoreActivities({
      runInTx,
      store: mock<CodingStore>(),
      owedEvents: { record: vi.fn() },
      relay: { wake: vi.fn() },
      planStream: () => NULL_PLAN_STREAM,
    });

    await expect(
      activities.releaseTaskSandbox({
        taskId: "019d0000-0000-7000-8000-000000000001",
        stamp: true,
      }),
    ).resolves.toBe("removed");
    expect(runInTx).not.toHaveBeenCalled();
  });
});
