import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { isPrivateServerSecret } from "../../mcp/private-server-secret.js";
import type { McpStore } from "../../mcp/store/index.js";
import { isEgressCaSecret } from "../../secrets/names.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { loggableError } from "../../util/loggable-error.js";
import type { EgressSubject } from "./credential.js";
import type { EgressAdmission } from "./policy.js";

const log = logger.child({ component: "skills.egress" });

export interface BoundSecretValuesDeps {
  runInTx: Transactor;
  secretsStore: Pick<SecretsStore, "getSecret">;
  /** Says which secrets are a private tool server's, which no skill uses. */
  mcpStore: Pick<McpStore, "listServers">;
  admit(subject: EgressSubject): Promise<EgressAdmission>;
}

/**
 * The values of `names` for the proxy's process to send (design/skills-egress.md →
 * Egress proxy → Substitution). It holds no secret of its own, so this answers
 * only for a run still admitted, and only with what its manifest binds. A name
 * without a value is left out; null is a run that no longer is.
 */
export async function boundSecretValues(
  deps: BoundSecretValuesDeps,
  subject: EgressSubject,
  names: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, string> | null> {
  // Cogmo's own key is never one to send, whatever the manifest declares.
  const readable = names.filter((name) => !isEgressCaSecret(name));
  const values = new Map<string, string>();
  await deps.runInTx(async (tx) => {
    // Filled again from the start when the transaction is retried.
    values.clear();
    for (const name of readable) {
      if (await isPrivateServerSecret(tx, deps.mcpStore, name)) continue;
      const value = await deps.secretsStore.getSecret(tx, name).catch((err: unknown) => {
        // One that cannot be decrypted is no value to send, as a missing one is.
        log.error({ err: loggableError(err), secret: name }, "a bound secret could not be read");
        return undefined;
      });
      if (value !== undefined) values.set(name, value);
    }
  });
  // Admitted after the read, so that a run that ended meanwhile gets none.
  const admission = await deps.admit(subject);
  if (admission.kind !== "admitted") return null;
  const bound = new Set(admission.bound.map(({ name }) => name));
  for (const name of names) if (!bound.has(name)) values.delete(name);
  const missing = names.filter((name) => !values.has(name));
  if (missing.length > 0) log.warn({ missing }, "a skill's bound secret has no value to send");
  return values;
}
