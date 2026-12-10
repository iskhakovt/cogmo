import type { Result } from "neverthrow";
import type { DirectClientDeps } from "./add-client.js";

/**
 * Move an active client to `revoked`, stamping `revoked_at` with `now`. The
 * row stays, and its name can be added again as a new client. `not_found`
 * when no active client has the name.
 */
export async function revokeDirectClient(
  deps: DirectClientDeps,
  args: { name: string; now: Date },
): Promise<Result<void, { kind: "not_found" }>> {
  const revoked = await deps.runInTx((tx) =>
    deps.transportStore.revokeDirectClient(tx, { name: args.name, now: args.now }),
  );
  return revoked.map(() => undefined);
}
