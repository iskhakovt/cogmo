import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Database, Transactor } from "../../db/index.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../../secrets/encryption.js";
import { DrizzleSecretsStore } from "../../secrets/store/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleSkillEgressStore } from "../store/egress.js";
import type { EgressCaDeps } from "./ca.js";
import { rotateEgressCa } from "./rotate-egress-ca.js";
import { takeUpEgressCa } from "./take-up-egress-ca.js";

let db: Database;
let close: () => Promise<void>;
let deps: EgressCaDeps;
let tx: Transactor;
const lock: BootstrapLock = (fn) => fn();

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

describe("rotateEgressCa", () => {
  it("mints the next generation, once until a holder takes it up", async () => {
    await takeUpEgressCa(deps);

    expect((await rotateEgressCa(deps))._unsafeUnwrap()).toEqual({ generation: 2 });
    expect((await rotateEgressCa(deps))._unsafeUnwrapErr()).toEqual({ kind: "rotation_pending" });
  });

  it("has nothing to rotate before the proxy's first start", async () => {
    expect((await rotateEgressCa(deps))._unsafeUnwrapErr()).toEqual({ kind: "no_ca" });
  });
});
