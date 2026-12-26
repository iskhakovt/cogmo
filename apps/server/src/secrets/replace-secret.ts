import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../db/index.js";
import { secretNamesOf } from "../mcp/config.js";
import type { McpStore } from "../mcp/store/index.js";
import { isGitHubIdentitySecret } from "./github.js";
import { isEgressCaSecret, isMcpSecret } from "./names.js";
import type { SecretsStore } from "./store/index.js";

export interface ReplaceSecretDeps {
  runInTx: Transactor;
  secretsStore: Pick<
    SecretsStore,
    "getSecretMeta" | "listSecrets" | "putSecret" | "replaceSecretValue"
  >;
  mcpStore: Pick<McpStore, "listServers">;
  readValue: () => Promise<Result<string, ReadValueError>>;
}

export type ReadValueError =
  /** Nothing is piped in. */
  | { kind: "terminal" }
  /** Bytes that aren't UTF-8. */
  | { kind: "not_text" };

export type ReplaceSecretError =
  /** No row has the name, nor may one be made for it; `known` are those that can be replaced. */
  | { kind: "unknown_name"; known: ReadonlyArray<string> }
  /** The proxy's CA, which Cogmo generates and rotates itself. */
  | { kind: "egress_ca" }
  /** A GitHub token bundled with its account and signing key, which setup builds. */
  | { kind: "github_identity" }
  | { kind: "empty_value" }
  /** Another command stored the name while the value was read. */
  | { kind: "stored_meanwhile" }
  | ReadValueError;

export type SecretWritten = { kind: "replaced" } | { kind: "stored" };

/**
 * Replace the value of a stored secret in place, so whatever points at its row
 * keeps pointing there. The name is judged before the value is read, and
 * a replacement writes only that row: one deleted meanwhile stays deleted.
 *
 * A name with no row is stored only if it is an MCP server's own
 * (`isMcpSecret`) and a server's config refers to it, both checked again in
 * the transaction that writes it, since reading the value can take minutes.
 */
export async function replaceSecret(
  deps: ReplaceSecretDeps,
  { name }: { name: string },
): Promise<Result<SecretWritten, ReplaceSecretError>> {
  if (isEgressCaSecret(name)) return err({ kind: "egress_ca" });
  if (isGitHubIdentitySecret(name)) return err({ kind: "github_identity" });
  const { secret, awaited } = await deps.runInTx(async (tx) => ({
    secret: await deps.secretsStore.getSecretMeta(tx, name),
    awaited: await awaitedByServer(tx, deps, name),
  }));
  if (secret === undefined && !awaited) return err(await unknownName(deps));

  const value = await deps.readValue();
  if (value.isErr()) return err(value.error);
  if (value.value.trim() === "") return err({ kind: "empty_value" });

  if (secret === undefined) return storeAwaited(deps, name, value.value);
  const replaced = await deps.runInTx((tx) =>
    deps.secretsStore.replaceSecretValue(tx, secret.id, value.value),
  );
  return replaced ? ok({ kind: "replaced" }) : err(await unknownName(deps));
}

/**
 * Store a server's secret that has no row. A row another command commits
 * after this transaction's checks fails the write with `40001`, and the
 * transactor's retry finds it. A server removed as this commits leaves its
 * secret stored, as removing one always does.
 */
async function storeAwaited(
  deps: ReplaceSecretDeps,
  name: string,
  plaintext: string,
): Promise<Result<SecretWritten, ReplaceSecretError>> {
  const stored = await deps.runInTx(async (tx) => {
    if ((await deps.secretsStore.getSecretMeta(tx, name)) !== undefined) {
      return err({ kind: "stored_meanwhile" } as const);
    }
    if (!(await awaitedByServer(tx, deps, name))) return err({ kind: "unawaited" } as const);
    await deps.secretsStore.putSecret(tx, { name, plaintext, description: "MCP server" });
    return ok({ kind: "stored" } as const);
  });
  if (stored.isOk()) return ok(stored.value);
  return err(
    await match(stored.error)
      .with({ kind: "unawaited" }, () => unknownName(deps))
      .with({ kind: "stored_meanwhile" }, async (e) => e)
      .exhaustive(),
  );
}

/** Whether an MCP server's config refers to `name`, one of the servers' own secrets. */
async function awaitedByServer(
  tx: Transaction,
  { mcpStore }: Pick<ReplaceSecretDeps, "mcpStore">,
  name: string,
): Promise<boolean> {
  if (!isMcpSecret(name)) return false;
  const servers = await mcpStore.listServers(tx);
  return servers.some(({ config }) => secretNamesOf(config).includes(name));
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
