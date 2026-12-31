import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import type { CodingLeftoverStore, LeftoverNews } from "./store/leftovers.js";
import { leftoversNotice, tellCodingLeftovers } from "./tell-coding-leftovers.js";

const NOW = new Date("2026-12-20T00:00:00Z");
const NEWS: ReadonlyArray<LeftoverNews> = [
  {
    ...{ taskId: "t1", repoName: "app", worktreePath: "/worktrees/app/t1" },
    ...{ status: "kept", reason: "ignored_files" },
  },
  { taskId: "t2", repoName: "app", worktreePath: "/worktrees/app/t2", status: "removed" },
  {
    ...{ taskId: "t3", repoName: "lib", worktreePath: "/worktrees/lib/t3" },
    ...{ status: "failing", since: new Date("2026-12-10T00:00:00Z"), reason: "no_identity" },
  },
];

function tell(news: ReadonlyArray<LeftoverNews>, posted: boolean) {
  const leftovers = mock<CodingLeftoverStore>();
  leftovers.listUntold.mockResolvedValue(news);
  const postToOwner = vi.fn(async () => posted);
  const told = tellCodingLeftovers({ runInTx: fakeRunInTx, leftovers, postToOwner }, { now: NOW });
  return { told, leftovers, postToOwner };
}

describe("tellCodingLeftovers", () => {
  it("posts one message, then marks what it named", async () => {
    const { told, leftovers, postToOwner } = tell(NEWS, true);

    expect(await told).toBe(3);
    expect(postToOwner).toHaveBeenCalledExactlyOnceWith(leftoversNotice(NEWS));
    expect(leftovers.markTold).toHaveBeenCalledWith(expect.anything(), NEWS, NOW);
    expect(leftovers.listUntold).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ failingBy: new Date("2026-12-13T00:00:00Z") }),
    );
  });

  it("still owes what no chat took", async () => {
    const { told, leftovers } = tell(NEWS, false);

    expect(await told).toBe(0);
    expect(leftovers.markTold).not.toHaveBeenCalled();
  });

  it("posts nothing with nothing to say", async () => {
    const { told, postToOwner } = tell([], true);

    expect(await told).toBe(0);
    expect(postToOwner).not.toHaveBeenCalled();
  });
});

describe("leftoversNotice", () => {
  it("names each clone, why one stays and where, and that home volumes stay", () => {
    const text = leftoversNotice(NEWS);

    expect(text).toContain("• app, task t1: files git ignores, such as .env. /worktrees/app/t1");
    expect(text).toContain(
      "• lib, task t3: the repo's GitHub credentials can't be loaded. /worktrees/lib/t3",
    );
    expect(text).toMatch(/Clone deleted[^\n]*:\n• app, task t2\n/);
    expect(text).toContain("cogmo-task-home-<task id>");
  });
});
