import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { codingRepoRow, codingTaskRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { ensureTaskImage } from "./ensure-task-image.js";
import type { CodingStore } from "./store/index.js";

const LIMITS = { cpus: 1, memory_bytes: 1, pids: 1 };

describe("ensureTaskImage", () => {
  it("pulls the repo's image under the activity's cancellation", async () => {
    const store = mock<CodingStore>();
    store.getTask.mockResolvedValue(codingTaskRow());
    store.getRepoById.mockResolvedValue(codingRepoRow({ devcontainer: null }));
    const ensureImagePresent = vi.fn(async () => {});
    const signal = new AbortController().signal;

    await ensureTaskImage(
      {
        runInTx: fakeRunInTx,
        store,
        sandbox: { ensureImagePresent },
        devbaseImage: "devbase",
        defaultResourceLimits: LIMITS,
      },
      { taskId: "t" },
      signal,
    );

    expect(ensureImagePresent).toHaveBeenCalledWith("devbase", LIMITS, signal);
  });
});
