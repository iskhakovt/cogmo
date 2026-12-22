import { err, ok, type Result } from "neverthrow";
import type { Transaction, Transactor } from "../db/index.js";
import { isGitHubIdentitySecret } from "./github.js";
import { isEgressCaSecret } from "./names.js";
import type { SecretsStore } from "./store/index.js";

export interface ReplaceSecretDeps {
  runInTx: Transactor;
  secretsStore: Pick<SecretsStore, "getSecretMeta" | "listSecrets" | "putSecret">;
  /** The new value, or null when the operator cancels. */
  readValue: (name: string) => Promise<string | null>;
}

export type ReplaceSecretError =
  /** No row has the name; `known` are those that can be replaced. */
  | { kind: "unknown_name"; known: ReadonlyArray<string> }
  /** The proxy's CA, which Cogmo generates and rotates itself. */
  | { kind: "egress_ca" }
  /** A GitHub token bundled with its account and signing key, which setup builds. */
  | { kind: "github_identity" }
  | { kind: "empty_value" }
  | { kind: "cancelled" };

/**
 * Replace the value of a stored secret in place, so whatever points at its row
 * keeps pointing there. The name is judged before the value is asked for, and
 * again in the transaction that writes, which never creates a row.
 */
export async function replaceSecret(
  deps: ReplaceSecretDeps,
  { name }: { name: string },
): Promise<Result<void, ReplaceSecretError>> {
  const asked = await deps.runInTx((tx) => checkReplaceable(deps.secretsStore, tx, name));
  if (asked.isErr()) return err(asked.error);

  const value = await deps.readValue(name);
  if (value === null) return err({ kind: "cancelled" });
  if (value.trim() === "") return err({ kind: "empty_value" });

  return deps.runInTx(async (tx) => {
    const current = await checkReplaceable(deps.secretsStore, tx, name);
    if (current.isErr()) return err(current.error);
    await deps.secretsStore.putSecret(tx, { name, plaintext: value });
    return ok();
  });
}

async function checkReplaceable(
  store: ReplaceSecretDeps["secretsStore"],
  tx: Transaction,
  name: string,
): Promise<Result<void, ReplaceSecretError>> {
  if (isEgressCaSecret(name)) return err({ kind: "egress_ca" });
  if (isGitHubIdentitySecret(name)) return err({ kind: "github_identity" });
  if ((await store.getSecretMeta(tx, name)) !== undefined) return ok();
  const known = (await store.listSecrets(tx))
    .map((secret) => secret.name)
    .filter((stored) => !isEgressCaSecret(stored) && !isGitHubIdentitySecret(stored))
    .sort();
  return err({ kind: "unknown_name", known });
}
