import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../db/index.js";
import { secretNamesOf } from "../mcp/config.js";
import type { McpStore } from "../mcp/store/index.js";
import { isGitHubIdentitySecret } from "./github.js";
import { isEgressCaSecret, isMcpSecret, isSkillSecret } from "./names.js";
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

/** What a new secret is for: a name of either's own is the only one a row is made for. */
export type NewSecretOwner = "mcp_server" | "skill";

export type SecretWritten = { kind: "replaced" } | { kind: "stored"; owner: NewSecretOwner };

/**
 * Replace the value of a stored secret in place, so whatever points at its row
 * keeps pointing there. The name is judged before the value is read, and
 * a replacement writes only that row: one deleted meanwhile stays deleted.
 *
 * A name with no row is stored only if it is a skill's own (`isSkillSecret`),
 * or an MCP server's own (`isMcpSecret`) that a server's config refers to. That
 * is checked again in the transaction that writes it, since reading the value
 * can take minutes.
 */
export async function replaceSecret(
  deps: ReplaceSecretDeps,
  { name }: { name: string },
): Promise<Result<SecretWritten, ReplaceSecretError>> {
  if (isEgressCaSecret(name)) return err({ kind: "egress_ca" });
  if (isGitHubIdentitySecret(name)) return err({ kind: "github_identity" });
  const { secret, owner } = await deps.runInTx(async (tx) => ({
    secret: await deps.secretsStore.getSecretMeta(tx, name),
    owner: await newSecretOwner(tx, deps, name),
  }));
  if (secret === undefined && owner === null) return err(await unknownName(deps));

  const value = await deps.readValue();
  if (value.isErr()) return err(value.error);
  if (value.value.trim() === "") return err({ kind: "empty_value" });

  if (secret === undefined) return storeNew(deps, name, value.value);
  const replaced = await deps.runInTx((tx) =>
    deps.secretsStore.replaceSecretValue(tx, secret.id, value.value),
  );
  return replaced ? ok({ kind: "replaced" }) : err(await unknownName(deps));
}

/**
 * Store a secret that has no row. A row another command commits
 * after this transaction's checks fails the write with `40001`, and the
 * transactor's retry finds it. A server removed as this commits leaves its
 * secret stored, as removing one always does.
 */
async function storeNew(
  deps: ReplaceSecretDeps,
  name: string,
  plaintext: string,
): Promise<Result<SecretWritten, ReplaceSecretError>> {
  const stored = await deps.runInTx(async (tx) => {
    if ((await deps.secretsStore.getSecretMeta(tx, name)) !== undefined) {
      return err({ kind: "stored_meanwhile" } as const);
    }
    const owner = await newSecretOwner(tx, deps, name);
    if (owner === null) return err({ kind: "unowned" } as const);
    const description = match(owner)
      .with("skill", () => "Skill")
      .with("mcp_server", () => "MCP server")
      .exhaustive();
    await deps.secretsStore.putSecret(tx, { name, plaintext, description });
    return ok({ kind: "stored", owner } as const);
  });
  if (stored.isOk()) return ok(stored.value);
  return err(
    await match(stored.error)
      .with({ kind: "unowned" }, () => unknownName(deps))
      .with({ kind: "stored_meanwhile" }, async (e) => e)
      .exhaustive(),
  );
}

/** Whose secret a new row under `name` would be; null when none may be made. */
async function newSecretOwner(
  tx: Transaction,
  { mcpStore }: Pick<ReplaceSecretDeps, "mcpStore">,
  name: string,
): Promise<NewSecretOwner | null> {
  if (isSkillSecret(name)) return "skill";
  if (!isMcpSecret(name)) return null;
  const servers = await mcpStore.listServers(tx);
  return servers.some(({ config }) => secretNamesOf(config).includes(name)) ? "mcp_server" : null;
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
