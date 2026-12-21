import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../../db/index.js";
import { FAKE_TX } from "../../../test/factories.js";
import type { TerminalTurnSweep, TurnRetentionStore } from "../../store/index.js";
import { sweepTerminalTurns } from "./sweep-terminal-turns.js";

const CUTOFF = new Date("2026-11-21T00:00:00.000Z");
const LIVE = new AbortController().signal;

function batch(turns: number): TerminalTurnSweep {
  return { turns, deliveries: turns };
}

function setup(batches: ReadonlyArray<number>) {
  const store = mock<TurnRetentionStore>();
  let call = 0;
  store.sweepTerminalTurns.mockImplementation(async () => batch(batches[call++] ?? 0));
  const transactions = { count: 0 };
  const runInTx: Transactor = (cb) => {
    transactions.count += 1;
    return cb(FAKE_TX);
  };
  return { deps: { runInTx, turnRetentionStore: store }, store, transactions };
}

describe("sweepTerminalTurns", () => {
  it("sweeps batches until one comes back short, each in its own transaction", async () => {
    const { deps, store, transactions } = setup([3, 3, 1, 3]);

    const swept = await sweepTerminalTurns(deps, {
      createdBefore: CUTOFF,
      batchSize: 3,
      maxBatches: 10,
      signal: LIVE,
    });

    expect(swept).toEqual({ turns: 7, deliveries: 7 });
    expect(store.sweepTerminalTurns.mock.calls).toEqual([
      [FAKE_TX, { createdBefore: CUTOFF, limit: 3 }],
      [FAKE_TX, { createdBefore: CUTOFF, limit: 3 }],
      [FAKE_TX, { createdBefore: CUTOFF, limit: 3 }],
    ]);
    expect(transactions.count).toBe(3);
  });

  it("stops at the batch bound, leaving the rest for the next run", async () => {
    const { deps, store } = setup([3, 3, 3, 3]);

    const swept = await sweepTerminalTurns(deps, {
      createdBefore: CUTOFF,
      batchSize: 3,
      maxBatches: 2,
      signal: LIVE,
    });

    expect(swept).toEqual({ turns: 6, deliveries: 6 });
    expect(store.sweepTerminalTurns).toHaveBeenCalledTimes(2);
  });

  it("stops between batches once the signal aborts", async () => {
    const { deps, store } = setup([3, 3, 3]);
    const cancel = new AbortController();
    store.sweepTerminalTurns.mockImplementationOnce(async () => {
      cancel.abort();
      return batch(3);
    });

    const swept = await sweepTerminalTurns(deps, {
      createdBefore: CUTOFF,
      batchSize: 3,
      maxBatches: 10,
      signal: cancel.signal,
    });

    expect(swept.turns).toBe(3);
    expect(store.sweepTerminalTurns).toHaveBeenCalledTimes(1);
  });
});
