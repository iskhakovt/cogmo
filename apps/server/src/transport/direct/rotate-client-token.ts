import type { Result } from "neverthrow";
import { newBearerToken } from "../../util/bearer-token.js";
import type { DirectClientDeps } from "./add-client.js";

/**
 * Replace an active client's bearer token. The raw token is returned once,
 * here; only its SHA-256 is stored. `not_found` when no active client has the
 * name.
 */
export async function rotateDirectClientToken(
  deps: DirectClientDeps,
  args: { name: string },
): Promise<Result<{ token: string }, { kind: "not_found" }>> {
  const { rawToken, tokenHash } = newBearerToken();
  const rotated = await deps.runInTx((tx) =>
    deps.transportStore.rotateDirectClientToken(tx, { name: args.name, tokenHash }),
  );
  return rotated.map(() => ({ token: rawToken }));
}
