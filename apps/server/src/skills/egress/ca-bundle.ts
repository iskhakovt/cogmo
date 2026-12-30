import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { assertOwnPrivateDir } from "../private-dir.js";
import type { SkillEgressStore } from "../store/egress.js";
import { parseEgressCa } from "./ca.js";

/** The CA certificates a session trusts, as a file to mount in it. */
export interface CaBundle {
  path: string;
  /** The generation that was `active` when the bundle was made. */
  generation: number;
}

/** No generation is active: no proxy has started on this database yet. */
export type CaBundleError = { kind: "no_active_ca" };

export interface CaBundleDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "listTrustedCas">;
  secretsStore: Pick<SecretsStore, "getSecret">;
  /** Holds one file per set of generations; created `0700`. */
  dir: string;
}

/**
 * The bundle a session created now mounts: the public roots and the
 * certificate of every generation not `retired` (design/skills-egress.md → Egress
 * proxy → CA rotation). Named for its content, so a rotation writes another
 * file and a session that mounted this one keeps it. No key is in it.
 */
export async function writeCaBundle(deps: CaBundleDeps): Promise<Result<CaBundle, CaBundleError>> {
  const trusted = await deps.runInTx(async (tx) => {
    const generations = await deps.store.listTrustedCas(tx);
    return Promise.all(
      generations.map(async ({ generation, secretName, status }) => {
        const stored = await deps.secretsStore.getSecret(tx, secretName);
        if (stored === undefined) throw new Error(`the secret ${secretName} is missing`);
        return { generation, status, cert: parseEgressCa(stored).cert };
      }),
    );
  });
  const active = trusted.find(({ status }) => status === "active");
  if (active === undefined) return err({ kind: "no_active_ca" });

  const pem = [...rootCertificates, ...trusted.map(({ cert }) => cert)]
    .map((cert) => `${cert.trim()}\n`)
    .join("");
  await mkdir(deps.dir, { recursive: true, mode: 0o700 });
  await assertOwnPrivateDir(deps.dir);
  const path = join(deps.dir, `${createHash("sha256").update(pem).digest("hex")}.pem`);
  if (!(await exists(path))) await publish(path, pem);
  return ok({ path, generation: active.generation });
}

/**
 * Whole or not there, whoever else writes it. Readable by all, since the
 * container's uid is not this process's; the directory keeps other host users out.
 */
async function publish(path: string, pem: string): Promise<void> {
  const partial = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(partial, pem, { flag: "wx" });
    await chmod(partial, 0o444);
    await rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
