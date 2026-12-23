import type { Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { newBearerToken } from "../util/bearer-token.js";
import type { ConnectorStore } from "./store/index.js";

export interface RotateConnectorTokenDeps {
  runInTx: Transactor;
  connectorStore: ConnectorStore;
}

/**
 * Replace an active connector's bearer token. The raw token is returned once,
 * here; only its SHA-256 is stored. `not_found` when no active connector has
 * the name.
 */
export async function rotateConnectorToken(
  deps: RotateConnectorTokenDeps,
  args: { name: string },
): Promise<Result<{ token: string }, { kind: "not_found" }>> {
  const { rawToken, tokenHash } = newBearerToken();
  const rotated = await deps.runInTx((tx) =>
    deps.connectorStore.rotateToken(tx, { name: args.name, tokenHash }),
  );
  return rotated.map(() => ({ token: rawToken }));
}
