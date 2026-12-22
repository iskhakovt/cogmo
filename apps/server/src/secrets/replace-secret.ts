import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { isGitHubIdentitySecret } from "./github.js";
import { isEgressCaSecret } from "./names.js";
import type { SecretsStore } from "./store/index.js";

export interface ReplaceSecretDeps {
  runInTx: Transactor;
  secretsStore: Pick<SecretsStore, "getSecretMeta" | "listSecrets" | "replaceSecretValue">;
  readValue: (name: string) => Promise<Result<string, ReadValueError>>;
}

export type ReadValueError =
  | { kind: "cancelled" }
  /** A prompt takes one line, and more was pasted. */
  | { kind: "several_lines" }
  /** Piped bytes that aren't UTF-8. */
  | { kind: "not_text" };

export type ReplaceSecretError =
  /** No row has the name; `known` are those that can be replaced. */
  | { kind: "unknown_name"; known: ReadonlyArray<string> }
  /** The proxy's CA, which Cogmo generates and rotates itself. */
  | { kind: "egress_ca" }
  /** A GitHub token bundled with its account and signing key, which setup builds. */
  | { kind: "github_identity" }
  | { kind: "empty_value" }
  | ReadValueError;

/**
 * Replace the value of a stored secret in place, so whatever points at its row
 * keeps pointing there. The name is judged before the value is asked for, and
 * only that row is written: one deleted meanwhile stays deleted.
 */
export async function replaceSecret(
  deps: ReplaceSecretDeps,
  { name }: { name: string },
): Promise<Result<void, ReplaceSecretError>> {
  if (isEgressCaSecret(name)) return err({ kind: "egress_ca" });
  if (isGitHubIdentitySecret(name)) return err({ kind: "github_identity" });
  const secret = await deps.runInTx((tx) => deps.secretsStore.getSecretMeta(tx, name));
  if (secret === undefined) return err(await unknownName(deps));

  const value = await deps.readValue(name);
  if (value.isErr()) return err(value.error);
  if (value.value.trim() === "") return err({ kind: "empty_value" });

  const replaced = await deps.runInTx((tx) =>
    deps.secretsStore.replaceSecretValue(tx, secret.id, value.value),
  );
  return replaced ? ok() : err(await unknownName(deps));
}

async function unknownName({
  runInTx,
  secretsStore,
}: ReplaceSecretDeps): Promise<ReplaceSecretError> {
  const known = (await runInTx((tx) => secretsStore.listSecrets(tx)))
    .map((secret) => secret.name)
    .filter((stored) => !isEgressCaSecret(stored) && !isGitHubIdentitySecret(stored))
    .sort();
  return { kind: "unknown_name", known };
}
