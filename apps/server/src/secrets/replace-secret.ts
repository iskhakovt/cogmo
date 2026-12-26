import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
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
  | ReadValueError;

/**
 * Replace the value of a stored secret in place, so whatever points at its row
 * keeps pointing there. The name is judged before the value is read, and
 * only that row is written: one deleted meanwhile stays deleted.
 *
 * A name with no row is stored only if it is an MCP server's own
 * (`isMcpSecret`) and a server's config refers to it.
 */
export async function replaceSecret(
  deps: ReplaceSecretDeps,
  { name }: { name: string },
): Promise<Result<"replaced" | "stored", ReplaceSecretError>> {
  if (isEgressCaSecret(name)) return err({ kind: "egress_ca" });
  if (isGitHubIdentitySecret(name)) return err({ kind: "github_identity" });
  const secret = await deps.runInTx((tx) => deps.secretsStore.getSecretMeta(tx, name));
  if (secret === undefined && !(await awaitedByServer(deps, name))) {
    return err(await unknownName(deps));
  }

  const value = await deps.readValue();
  if (value.isErr()) return err(value.error);
  if (value.value.trim() === "") return err({ kind: "empty_value" });

  if (secret === undefined) {
    await deps.runInTx((tx) =>
      deps.secretsStore.putSecret(tx, { name, plaintext: value.value, description: "MCP server" }),
    );
    return ok("stored");
  }
  const replaced = await deps.runInTx((tx) =>
    deps.secretsStore.replaceSecretValue(tx, secret.id, value.value),
  );
  return replaced ? ok("replaced") : err(await unknownName(deps));
}

/** Whether an MCP server's config refers to `name`, one of the servers' own secrets. */
async function awaitedByServer(
  { runInTx, mcpStore }: ReplaceSecretDeps,
  name: string,
): Promise<boolean> {
  if (!isMcpSecret(name)) return false;
  const servers = await runInTx((tx) => mcpStore.listServers(tx));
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
