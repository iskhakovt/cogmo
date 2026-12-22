import { type EgressCaDeps, mintEgressCa, parseEgressCa } from "./ca.js";
import type { EgressCa } from "./proxy.js";

/**
 * The CA a new proxy holder signs with: the active generation, the first one
 * minted when there is none. A `retiring` one is retired: only the holder
 * signs, and it signs with the active one.
 */
export async function takeUpEgressCa(deps: EgressCaDeps): Promise<EgressCa> {
  return deps.bootstrapLock(async () => {
    const active = await deps.runInTx((tx) => deps.store.getActiveCa(tx));
    if (active === null) {
      const minted = await mintEgressCa(deps);
      if (minted.isErr()) throw new Error("an egress CA is retiring and none is active");
      return minted.value.ca;
    }
    const stored = await deps.runInTx(async (tx) => {
      await deps.store.retireCa(tx);
      return deps.secretsStore.getSecret(tx, active.secretName);
    });
    if (stored === undefined) throw new Error(`the secret ${active.secretName} is missing`);
    return parseEgressCa(stored);
  });
}
