import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../../test/factories.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import type { TurnRetentionStore } from "../../store/index.js";
import { sweepTurnObjects } from "./sweep-turn-objects.js";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../../../logger.js", () => ({ logger: { child: () => log } }));

const PATHS = [1, 2, 3, 4].map((lease) => `generated/turn-1/1/0/${lease}.png`);
const CUTOFFS = { createdBefore: new Date(1), toolRowsBefore: new Date(2) };

/** A turn whose third attempt settled, over a bucket holding `PATHS`. */
function setup() {
  const bucket = new Set(PATHS);
  const attachments = mock<AttachmentStore>();
  attachments.list.mockImplementation(async (prefix) =>
    ok([...bucket].filter((path) => path.startsWith(prefix))),
  );
  attachments.delete.mockImplementation(async (path) => {
    bucket.delete(path);
  });
  const store = mock<TurnRetentionStore>();
  store.readSettledToolCalls.mockResolvedValue({
    kind: "present",
    settled: [{ iteration: 1, position: 0, lease: 3, text: "done" }],
  });
  const cancel = new AbortController();
  const sweep = (timeoutMs: number) =>
    sweepTurnObjects(
      { runInTx: fakeRunInTx, turnRetentionStore: store, attachments },
      { ...CUTOFFS, turnId: "turn-1", signal: cancel.signal, timeoutMs },
    );
  return { bucket, attachments, store, cancel, sweep };
}

/** The operation and class of each logged failure. */
const logged = () =>
  log.warn.mock.calls.map(([fields]) => [fields.turnId, fields.operation, fields.errorClass]);

describe("sweepTurnObjects", () => {
  beforeEach(() => {
    log.warn.mockClear();
  });

  it("deletes the turn's stray objects under its own prefix, and nothing on a re-run", async () => {
    const { bucket, attachments, store, sweep } = setup();
    bucket.add("generated/turn-10/1/0/1.png");

    expect(await sweep(15_000)).toEqual({ kind: "swept", deleted: 3 });
    expect([...bucket]).toEqual([PATHS[2], "generated/turn-10/1/0/1.png"]);
    expect(store.readSettledToolCalls).toHaveBeenCalledWith(expect.anything(), {
      ...CUTOFFS,
      turnId: "turn-1",
    });
    expect(attachments.list.mock.calls.map(([prefix]) => prefix)).toEqual(["generated/turn-1/"]);

    expect(await sweep(15_000)).toEqual({ kind: "swept", deleted: 0 });
    expect(logged()).toEqual([]);
  });

  it("touches no object of a turn whose rows are gone", async () => {
    const { attachments, store, sweep } = setup();
    store.readSettledToolCalls.mockResolvedValue({ kind: "gone" });

    expect(await sweep(15_000)).toEqual({ kind: "gone" });
    expect(attachments.list).not.toHaveBeenCalled();
    expect(attachments.delete).not.toHaveBeenCalled();
    expect(logged()).toEqual([]);
  });

  it("fails on a settled read that throws, touching no object", async () => {
    const { attachments, store, sweep } = setup();
    store.readSettledToolCalls.mockRejectedValue(new TypeError("SENTINEL private text"));

    expect(await sweep(15_000)).toEqual({ kind: "failed", deleted: 0 });
    expect(attachments.list).not.toHaveBeenCalled();
    expect(logged()).toEqual([["turn-1", "read", "TypeError"]]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("SENTINEL");
  });

  it.each([
    [{ kind: "request_failed", cause: new TypeError("socket hang up") } as const, "TypeError"],
    [{ kind: "cut_short" } as const, "cut_short"],
    [{ kind: "undecodable_key" } as const, "undecodable_key"],
  ])("fails and deletes nothing on a listing's %o", async (failure, errorClass) => {
    const { attachments, sweep } = setup();
    attachments.list.mockResolvedValue(err(failure));

    expect(await sweep(15_000)).toEqual({ kind: "failed", deleted: 0 });
    expect(attachments.delete).not.toHaveBeenCalled();
    expect(logged()).toEqual([["turn-1", "list", errorClass]]);
  });

  it("goes on past a failed delete, fails, and finishes on the next run", async () => {
    const { bucket, attachments, sweep } = setup();
    attachments.delete.mockRejectedValueOnce(new TypeError("SlowDown"));

    expect(await sweep(15_000)).toEqual({ kind: "failed", deleted: 2 });
    expect([...bucket]).toEqual([PATHS[0], PATHS[2]]);
    expect(logged()).toEqual([["turn-1", "delete", "TypeError"]]);
    expect(await sweep(15_000)).toEqual({ kind: "swept", deleted: 1 });
  });

  it("fails once its own time passes, before the next delete", async () => {
    const { attachments, sweep } = setup();
    attachments.delete.mockImplementationOnce(
      (_path, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve());
        }),
    );

    expect(await sweep(20)).toEqual({ kind: "failed", deleted: 1 });
    expect(attachments.delete).toHaveBeenCalledTimes(1);
    expect(logged()).toHaveLength(1);
  });

  it("ends aborted, logging no failure, once the run's signal aborts", async () => {
    const { attachments, cancel, sweep } = setup();
    attachments.delete.mockImplementationOnce(async () => cancel.abort());

    expect(await sweep(15_000)).toEqual({ kind: "aborted", deleted: 1 });
    expect(attachments.delete).toHaveBeenCalledTimes(1);

    attachments.list.mockResolvedValue(
      err({ kind: "request_failed", cause: new Error("aborted") }),
    );
    expect(await sweep(15_000)).toEqual({ kind: "aborted", deleted: 0 });
    expect(logged()).toEqual([]);
  });
});
