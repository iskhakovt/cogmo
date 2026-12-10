import { err, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { newBearerToken } from "../../util/bearer-token.js";
import type { DirectClientStore } from "../store/index.js";

/** A client name: lowercase ASCII letters, digits, `-` and `_`, letter-led, at most 32 chars. */
export const DIRECT_CLIENT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export interface DirectClientDeps {
  runInTx: Transactor;
  transportStore: DirectClientStore;
}

export type AddDirectClientError = { kind: "invalid_name" } | { kind: "name_taken" };

/**
 * Register a Direct client and its reply cursor, and mint its bearer token.
 * The raw token is returned once, here; only its SHA-256 is stored.
 * `name_taken` when an active client holds the name.
 */
export async function addDirectClient(
  deps: DirectClientDeps,
  args: { name: string },
): Promise<Result<{ id: string; token: string }, AddDirectClientError>> {
  if (!DIRECT_CLIENT_NAME_RE.test(args.name)) return err({ kind: "invalid_name" });
  const { rawToken, tokenHash } = newBearerToken();
  const inserted = await deps.runInTx((tx) =>
    deps.transportStore.insertDirectClient(tx, { name: args.name, tokenHash }),
  );
  return inserted.map(({ id }) => ({ id, token: rawToken }));
}
