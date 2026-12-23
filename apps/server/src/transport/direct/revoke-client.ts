import { ok, type Result } from "neverthrow";
import type { DirectClientDeps } from "./add-client.js";

/**
 * Move an active client to `revoked`, stamping `revoked_at` with `now`, and
 * close its sessions in the same transaction, so nothing is delivered to them.
 * The row stays, and its name can be added again as a new client. `not_found`
 * when no active client has the name, with nothing closed.
 */
export async function revokeDirectClient(
  deps: DirectClientDeps,
  args: { name: string; now: Date },
): Promise<Result<void, { kind: "not_found" }>> {
  return deps.runInTx(async (tx) => {
    const revoked = await deps.transportStore.revokeDirectClient(tx, args);
    if (revoked.isErr()) return revoked.map(() => undefined);
    await deps.transportStore.closeDirectClientSessions(tx, revoked.value.id);
    return ok(undefined);
  });
}
