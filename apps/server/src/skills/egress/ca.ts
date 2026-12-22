import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { EgressCa } from "./proxy.js";

/** Custody of the CA the proxy signs with (design/skills.md → Egress proxy → CA rotation). */

/** Secrets under this prefix are the proxy's own; `ctx.secrets.get` refuses them. */
const CA_SECRET_PREFIX = "egress-ca/";

export function isEgressCaSecret(name: string): boolean {
  return name.startsWith(CA_SECRET_PREFIX);
}

const EgressCaSchema = z.object({ key: z.string().min(1), cert: z.string().min(1) });

export interface EgressCaDeps {
  bootstrapLock: BootstrapLock;
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "getActiveCa" | "insertCa" | "retireCa">;
  secretsStore: Pick<SecretsStore, "getSecret" | "putSecret">;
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

/**
 * The CA a starting listener signs with: the active generation, the first one
 * minted when there is none. A `retiring` one is retired, since a listener
 * that starts leaves nothing running that trusts it alone.
 */
export async function takeUpEgressCa(deps: EgressCaDeps): Promise<EgressCa> {
  return deps.bootstrapLock(async () => {
    const active = await deps.runInTx((tx) => deps.store.getActiveCa(tx));
    if (active === null) {
      const minted = await mint(deps);
      if (minted.isErr()) throw new Error("an egress CA is retiring and none is active");
      return minted.value.ca;
    }
    const stored = await deps.runInTx(async (tx) => {
      await deps.store.retireCa(tx);
      return deps.secretsStore.getSecret(tx, active.secretName);
    });
    if (stored === undefined) throw new Error(`the secret ${active.secretName} is missing`);
    return EgressCaSchema.parse(JSON.parse(stored));
  });
}

/** Why a rotation was refused. */
export type RotateEgressCaError =
  /** The proxy has not run yet, so there is nothing to rotate. */
  | { kind: "no_ca" }
  /** The last rotation waits for the next `cogmo serve` start. */
  | { kind: "rotation_pending" };

/** Mints the next generation, which the listener takes up at its next start. */
export async function rotateEgressCa(
  deps: EgressCaDeps,
): Promise<Result<{ generation: number }, RotateEgressCaError>> {
  return deps.bootstrapLock(async () => {
    const active = await deps.runInTx((tx) => deps.store.getActiveCa(tx));
    if (active === null) return err({ kind: "no_ca" });
    return (await mint(deps)).map(({ generation }) => ({ generation }));
  });
}

async function mint(
  deps: EgressCaDeps,
): Promise<Result<{ generation: number; ca: EgressCa }, { kind: "rotation_pending" }>> {
  const ca = await deps.generate();
  return deps.runInTx(async (tx) => {
    const inserted = await deps.store.insertCa(
      tx,
      (generation) => `${CA_SECRET_PREFIX}${generation}`,
    );
    if (inserted === "retiring_exists") return err({ kind: "rotation_pending" });
    await deps.secretsStore.putSecret(tx, {
      name: inserted.secretName,
      plaintext: JSON.stringify(ca),
      description: "Signs the skills egress proxy's certificates",
    });
    return ok({ generation: inserted.generation, ca });
  });
}
