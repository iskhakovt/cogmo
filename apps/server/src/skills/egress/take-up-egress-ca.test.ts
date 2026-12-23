import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Database, Transactor } from "../../db/index.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../../secrets/encryption.js";
import { isEgressCaSecret } from "../../secrets/names.js";
import { DrizzleSecretsStore, type SecretsStore } from "../../secrets/store/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleSkillEgressStore } from "../store/egress.js";
import type { EgressCaDeps } from "./ca.js";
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

describe("takeUpEgressCa", () => {
  it("mints the first CA once, under the bootstrap lock, and reads it after", async () => {
    const first = await takeUpEgressCa(deps);

    expect(await takeUpEgressCa(deps)).toEqual(first);
    expect(locked).toHaveBeenCalledTimes(2);
  });

  it("takes up a rotation, and rotates again only then", async () => {
    const first = await takeUpEgressCa(deps);
    expect((await rotateEgressCa(deps))._unsafeUnwrap()).toEqual({ generation: 2 });
    expect((await rotateEgressCa(deps))._unsafeUnwrapErr()).toEqual({ kind: "rotation_pending" });

    const second = await takeUpEgressCa(deps);
    expect(second).not.toEqual(first);
    expect((await rotateEgressCa(deps))._unsafeUnwrap()).toEqual({ generation: 3 });
  });

  it("does not start without the active generation's key", async () => {
    await takeUpEgressCa(deps);
    const secretsStore = mock<SecretsStore>();
    secretsStore.getSecret.mockResolvedValue(undefined);

    await expect(takeUpEgressCa({ ...deps, secretsStore })).rejects.toThrow("egress-ca/1");
  });

  it("overwrites no secret that already has a generation's name", async () => {
    const secretsStore = new DrizzleSecretsStore(Buffer.alloc(32));
    await tx((trx) => secretsStore.putSecret(trx, { name: "egress-ca/1", plaintext: "not ours" }));

    await expect(takeUpEgressCa({ ...deps, secretsStore })).rejects.toThrow("egress-ca/1");

    expect(await tx((trx) => secretsStore.getSecret(trx, "egress-ca/1"))).toBe("not ours");
    expect(await tx((trx) => deps.store.getActiveCa(trx))).toBeNull();
  });

  it("keeps its key under names skills are refused", async () => {
    await takeUpEgressCa(deps);
    const names = (await tx((trx) => new DrizzleSecretsStore(Buffer.alloc(32)).listSecrets(trx)))
      .map(({ name }) => name)
      .filter(isEgressCaSecret);

    expect(names).toEqual(["egress-ca/1"]);
    expect(isEgressCaSecret("weather_key")).toBe(false);
  });
});
