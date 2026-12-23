import type { Transactor } from "../db/index.js";

class LostRace extends Error {}

/**
 * A transactor whose first transaction that satisfies `loses` rolls back, as a
 * serialization failure does, and runs again once `meanwhile` has committed.
 */
export function losingFirstRace(
  runInTx: Transactor,
  race: { loses: () => boolean; meanwhile: () => Promise<void> },
): Transactor {
  let lost = false;
  return async (cb) => {
    try {
      return await runInTx(async (tx) => {
        const result = await cb(tx);
        if (!lost && race.loses()) throw new LostRace();
        return result;
      });
    } catch (error) {
      if (!(error instanceof LostRace)) throw error;
      lost = true;
      await race.meanwhile();
      return runInTx(cb);
    }
  };
}
