import { X509Certificate } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Database, Transactor } from "../../db/index.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../../secrets/encryption.js";
import { DrizzleSecretsStore, type SecretsStore } from "../../secrets/store/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleSkillEgressStore } from "../store/egress.js";
import { type EgressCaDeps, generateEgressCa, isEgressCaSecret } from "./ca.js";
import { rotateEgressCa } from "./rotate-egress-ca.js";
import { takeUpEgressCa } from "./take-up-egress-ca.js";

let db: Database;
let close: () => Promise<void>;
let deps: EgressCaDeps;
let tx: Transactor;
const locked = vi.fn();
const lock: BootstrapLock = async (fn) => {
  locked();
  return fn();
};

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  let minted = 0;
  deps = {
    bootstrapLock: lock,
    runInTx: tx,
    store: new DrizzleSkillEgressStore(),
    secretsStore: new DrizzleSecretsStore(
      deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/secrets-at-rest/v1"),
    ),
    generate: async () => {
      minted += 1;
      return { key: `key-${minted}`, cert: `cert-${minted}` };
    },
  };
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

describe("the egress ca", () => {
  it("is minted once, under the bootstrap lock, and read after", async () => {
    const first = await takeUpEgressCa(deps);

    expect(await takeUpEgressCa(deps)).toEqual(first);
    expect(locked).toHaveBeenCalledTimes(2);
  });

  it("changes at the start after a rotation, and rotates again only then", async () => {
    const first = await takeUpEgressCa(deps);
    expect((await rotateEgressCa(deps))._unsafeUnwrap()).toEqual({ generation: 2 });
    expect((await rotateEgressCa(deps))._unsafeUnwrapErr()).toEqual({ kind: "rotation_pending" });

    const second = await takeUpEgressCa(deps);
    expect(second).not.toEqual(first);
    expect((await rotateEgressCa(deps))._unsafeUnwrap()).toEqual({ generation: 3 });
  });

  it("has nothing to rotate before the proxy's first start", async () => {
    expect((await rotateEgressCa(deps))._unsafeUnwrapErr()).toEqual({ kind: "no_ca" });
  });

  it("does not start without the active generation's key", async () => {
    await takeUpEgressCa(deps);
    const secretsStore = mock<SecretsStore>();
    secretsStore.getSecret.mockResolvedValue(undefined);

    await expect(takeUpEgressCa({ ...deps, secretsStore })).rejects.toThrow("egress-ca/1");
  });

  it("keeps its key under names skills are refused", async () => {
    await takeUpEgressCa(deps);
    const names = (await tx((trx) => new DrizzleSecretsStore(Buffer.alloc(32)).listSecrets(trx)))
      .map(({ name }) => name)
      .filter(isEgressCaSecret);

    expect(names).toEqual(["egress-ca/1"]);
    expect(isEgressCaSecret("weather_key")).toBe(false);
  });

  it("generates a certificate that can sign", async () => {
    const { cert, key } = await generateEgressCa();

    expect(new X509Certificate(cert)).toMatchObject({ ca: true });
    expect(key).toContain("PRIVATE KEY");
  });
});
