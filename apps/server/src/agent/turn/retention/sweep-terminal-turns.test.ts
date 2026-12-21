import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { FAKE_TX, fakeRunInTx } from "../../../test/factories.js";
import type { TerminalTurnSweep, TurnRetentionStore } from "../../store/index.js";
import { sweepTerminalTurns } from "./sweep-terminal-turns.js";

const CUTOFF = new Date("2026-11-21T00:00:00.000Z");

function batch(turns: number): TerminalTurnSweep {
  return { turns, deliveries: turns };
}

function setup(batches: ReadonlyArray<number>) {
  const store = mock<TurnRetentionStore>();
  let call = 0;
  store.sweepTerminalTurns.mockImplementation(async () => batch(batches[call++] ?? 0));
  return { deps: { runInTx: fakeRunInTx, turnRetentionStore: store }, store };
}

describe("sweepTerminalTurns", () => {
  it("sweeps batches until one comes back short, each in its own transaction", async () => {
    const { deps, store } = setup([3, 3, 1, 3]);

    const swept = await sweepTerminalTurns(deps, {
      createdBefore: CUTOFF,
      batchSize: 3,
      maxBatches: 10,
    });

    expect(swept).toEqual({ turns: 7, deliveries: 7 });
    expect(store.sweepTerminalTurns.mock.calls).toEqual([
      [FAKE_TX, { createdBefore: CUTOFF, limit: 3 }],
      [FAKE_TX, { createdBefore: CUTOFF, limit: 3 }],
      [FAKE_TX, { createdBefore: CUTOFF, limit: 3 }],
    ]);
  });

  it("stops at the batch bound, leaving the rest for the next run", async () => {
    const { deps, store } = setup([3, 3, 3, 3]);

    const swept = await sweepTerminalTurns(deps, {
      createdBefore: CUTOFF,
      batchSize: 3,
      maxBatches: 2,
    });

    expect(swept).toEqual({ turns: 6, deliveries: 6 });
    expect(store.sweepTerminalTurns).toHaveBeenCalledTimes(2);
  });
});
