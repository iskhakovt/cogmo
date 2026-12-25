import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../agent/coding/store/index.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import { type CodingCliDeps, codingCli } from "./coding.js";
import { type CliIo, type LoadDeps, runCli } from "./run.js";

const TASK_ID = "019d0000-0000-7000-8000-000000000001";

function deps() {
  const codingStore = mock<CodingStore>();
  codingStore.cancelTaskIfActive.mockResolvedValue({ kind: "cancelled", conversationId: null });
  codingStore.listTasks.mockResolvedValue([]);
  return { runInTx: fakeRunInTx, codingStore };
}

function run(argv: readonly string[], d: CodingCliDeps, io: CliIo): Promise<number> {
  return runCli(
    codingCli(io, async () => d),
    argv,
    io,
  );
}

describe("codingCli", () => {
  it.each([[[]], [["--help"]], [["cancel", "--help"]], [["list", "--help"]]])(
    "prints help for %j on stdout, exits 0, and loads nothing",
    async (argv) => {
      const loadDeps = vi.fn<LoadDeps<CodingCliDeps>>(async () => deps());
      const { io, out, err } = captureIo();

      expect(await runCli(codingCli(io, loadDeps), argv, io)).toBe(0);
      expect(out.join("\n")).toMatch(/^coding/);
      expect(err).toEqual([]);
      expect(loadDeps).not.toHaveBeenCalled();
    },
  );

  describe("cancel", () => {
    it("cancels the task as user_cancelled (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();

      expect(await run(["cancel", TASK_ID], d, io)).toBe(0);
      expect(out).toEqual([`Cancelled coding task ${TASK_ID}.`]);
      expect(err).toEqual([]);
      expect(d.codingStore.cancelTaskIfActive).toHaveBeenCalledWith(
        expect.anything(),
        TASK_ID,
        "user_cancelled",
      );
    });

    it.each([
      [{ kind: "already_terminal", status: "pr_open" } as const, "has already ended: pr_open."],
      [{ kind: "already_terminal", status: "cancelled" } as const, "has already ended: cancelled."],
      [{ kind: "not_found" } as const, `No coding task ${TASK_ID}.`],
    ])("reports %j on stderr (exit 1)", async (outcome, message) => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.codingStore.cancelTaskIfActive.mockResolvedValue(outcome);

      expect(await run(["cancel", TASK_ID], d, io)).toBe(1);
      expect(err.join("\n")).toContain(message);
      expect(out).toEqual([]);
    });

    it.each([
      [["not-a-uuid"], /expected a lowercase UUID, got "not-a-uuid"/],
      [[TASK_ID.toUpperCase()], /expected a lowercase UUID/],
      [[`${TASK_ID}x`], /expected a lowercase UUID/],
      [[""], /argument 2 is empty/],
      [[], /No value provided for task-id/],
      [[TASK_ID, "extra"], /Unknown arguments/],
    ])("rejects cancel %j with exit 2 before loading anything", async (args, message) => {
      const loadDeps = vi.fn<LoadDeps<CodingCliDeps>>(async () => deps());
      const { io, out, err } = captureIo();

      expect(await runCli(codingCli(io, loadDeps), ["cancel", ...args], io)).toBe(2);
      expect(err.join("\n")).toMatch(message);
      expect(out).toEqual([]);
      expect(loadDeps).not.toHaveBeenCalled();
    });

    it("propagates a store failure instead of reporting an outcome", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.codingStore.cancelTaskIfActive.mockRejectedValue(new Error("connection reset"));

      await expect(run(["cancel", TASK_ID], d, io)).rejects.toThrow("connection reset");
      expect(out).toEqual([]);
    });
  });

  describe("list", () => {
    it("says so when there are none (exit 0)", async () => {
      const { io, out, err } = captureIo();

      expect(await run(["list"], deps(), io)).toBe(0);
      expect(out).toEqual(["No coding tasks."]);
      expect(err).toEqual([]);
    });

    it("prints a line per task in the store's order, with the goal flattened and cut (exit 0)", async () => {
      const d = deps();
      d.codingStore.listTasks.mockResolvedValue([
        {
          id: TASK_ID,
          status: "executing",
          repoName: "cogmo",
          goal: "Fix the\tflaky\n\n  test",
          installRetryAt: null,
          createdAt: new Date("2026-12-04T10:00:00.000Z"),
        },
        {
          id: "019d0000-0000-7000-8000-000000000002",
          status: "pr_open",
          repoName: "skills",
          goal: `${"a".repeat(70)} tail`,
          installRetryAt: null,
          createdAt: new Date("2026-12-03T10:00:00.000Z"),
        },
      ]);
      const { io, out, err } = captureIo();

      expect(await run(["list"], d, io)).toBe(0);
      expect(out).toEqual([
        "id\tstatus\trepo\tcreated\tgoal",
        `${TASK_ID}\texecuting\tcogmo\t2026-12-04T10:00:00.000Z\tFix the flaky test`,
        `019d0000-0000-7000-8000-000000000002\tpr_open\tskills\t2026-12-03T10:00:00.000Z\t${"a".repeat(59)}…`,
      ]);
      expect(err).toEqual([]);
    });

    it.each([
      { status: "verifying", inMs: 60_000, shown: true },
      { status: "verifying", inMs: -60_000, shown: false },
      { status: "failed", inMs: 60_000, shown: false },
    ] as const)(
      "shows an install's next try while the run waits for it: $status, $inMs ms ahead",
      async ({ status, inMs, shown }) => {
        const installRetryAt = new Date(Date.now() + inMs);
        const d = deps();
        d.codingStore.listTasks.mockResolvedValue([
          {
            id: TASK_ID,
            status,
            repoName: "skills",
            goal: "Add echo",
            installRetryAt,
            createdAt: new Date("2026-12-04T10:00:00.000Z"),
          },
        ]);
        const { io, out } = captureIo();

        expect(await run(["list"], d, io)).toBe(0);
        const cell = shown
          ? `${status} (install retried at ${installRetryAt.toISOString()})`
          : status;
        expect(out[1]?.split("\t")[1]).toBe(cell);
      },
    );

    it.each([
      ["an ANSI sequence", "\x1b[2K\x1b[1Arm -rf\x1b[0m done", "rm -rf done"],
      ["C0 controls", "back\x08\x08space\x00bell\x07", "back space bell"],
      ["an 8-bit CSI sequence", "csi\x9b2Kend", "csiend"],
      ["C1 controls", "next\x85line\x8dup", "next line up"],
      ["an astral char at the cut", `${"a".repeat(58)}😀😀tail`, `${"a".repeat(58)}😀…`],
    ])("prints a goal with %s as plain text", async (_label, goal, excerpt) => {
      const d = deps();
      d.codingStore.listTasks.mockResolvedValue([
        {
          id: TASK_ID,
          status: "queued",
          repoName: "cogmo",
          goal,
          installRetryAt: null,
          createdAt: new Date("2026-12-04T10:00:00.000Z"),
        },
      ]);
      const { io, out } = captureIo();

      expect(await run(["list"], d, io)).toBe(0);
      expect(out[1]).toBe(`${TASK_ID}\tqueued\tcogmo\t2026-12-04T10:00:00.000Z\t${excerpt}`);
    });

    it("rejects an argument with exit 2 before loading anything", async () => {
      const loadDeps = vi.fn<LoadDeps<CodingCliDeps>>(async () => deps());
      const { io, out, err } = captureIo();

      expect(await runCli(codingCli(io, loadDeps), ["list", "extra"], io)).toBe(2);
      expect(err.join("\n")).toMatch(/Unknown arguments/);
      expect(out).toEqual([]);
      expect(loadDeps).not.toHaveBeenCalled();
    });

    it("propagates a store failure", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.codingStore.listTasks.mockRejectedValue(new Error("connection reset"));

      await expect(run(["list"], d, io)).rejects.toThrow("connection reset");
      expect(out).toEqual([]);
    });
  });
});
