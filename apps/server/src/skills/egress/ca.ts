import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { EgressCa } from "./proxy.js";

/** Custody of the CA the proxy signs with (design/skills.md → Egress proxy → CA rotation). */

/** The secret of a CA generation, which is the proxy's own and never a skill's. */
const caSecretName = (generation: number) => `egress-ca/${generation}`;

export function isEgressCaSecret(name: string): boolean {
  return /^egress-ca\/\d+$/.test(name);
}

const EgressCaSchema = z.object({ key: z.string().min(1), cert: z.string().min(1) });

export interface EgressCaDeps {
  bootstrapLock: BootstrapLock;
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "getActiveCa" | "insertCa" | "retireCa">;
  secretsStore: Pick<SecretsStore, "getSecret" | "getSecretMeta" | "putSecret">;
  generate(): Promise<EgressCa>;
}

/** A new CA, whose certificate names Cogmo. */
export async function generateEgressCa(): Promise<EgressCa> {
  const { generateCACertificate } = await import("mockttp");
  const { key, cert } = await generateCACertificate({
    subject: { commonName: "Cogmo skills egress CA", organizationName: "Cogmo" },
  });
  return { key, cert };
}

/** The CA a generation's secret holds. */
export function parseEgressCa(stored: string): EgressCa {
  return EgressCaSchema.parse(JSON.parse(stored));
}

/** The next generation and its secret, `active`, the one before it `retiring`. */
export async function mintEgressCa(
  deps: EgressCaDeps,
): Promise<Result<{ generation: number; ca: EgressCa }, { kind: "rotation_pending" }>> {
  const ca = await deps.generate();
  return deps.runInTx(async (tx) =>
    match(await deps.store.insertCa(tx, caSecretName))
      .with({ kind: "retiring_exists" }, () => err({ kind: "rotation_pending" as const }))
      .with({ kind: "inserted" }, async ({ generation, secretName }) => {
        // The operator's, since a generation's own goes with its row. Thrown to undo the insert.
        if ((await deps.secretsStore.getSecretMeta(tx, secretName)) !== undefined) {
          throw new Error(`a secret named ${secretName} already exists`);
        }
        await deps.secretsStore.putSecret(tx, {
          name: secretName,
          plaintext: JSON.stringify(ca),
          description: "Signs the skills egress proxy's certificates",
        });
        return ok({ generation, ca });
      })
      .exhaustive(),
  );
}
