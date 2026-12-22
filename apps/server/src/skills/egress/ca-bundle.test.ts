import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rootCertificates } from "node:tls";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database } from "../../db/index.js";
import { DrizzleSecretsStore, type SecretsStore } from "../../secrets/store/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleSkillEgressStore } from "../store/egress.js";
import type { EgressCaDeps } from "./ca.js";
import { type CaBundleDeps, writeCaBundle } from "./ca-bundle.js";
import { rotateEgressCa } from "./rotate-egress-ca.js";
import { takeUpEgressCa } from "./take-up-egress-ca.js";

let db: Database;
let close: () => Promise<void>;
let ca: EgressCaDeps;
let deps: CaBundleDeps;
let parent: string;
let minted: number;

beforeAll(async () => {
  const database = await createTestDatabase();
  ({ db, close } = database);
  ca = {
    bootstrapLock: (fn) => fn(),
    runInTx: database.tx,
    store: new DrizzleSkillEgressStore(),
    secretsStore: new DrizzleSecretsStore(Buffer.alloc(32)),
    generate: async () => {
      minted += 1;
      return { key: `key-${minted}`, cert: `cert-${minted}` };
    },
  };
});

beforeEach(async () => {
  minted = 0;
  parent = await mkdtemp(join(tmpdir(), "cogmo-ca-bundle-"));
  deps = {
    runInTx: ca.runInTx,
    store: new DrizzleSkillEgressStore(),
    secretsStore: ca.secretsStore,
    dir: join(parent, "egress-ca"),
  };
});

afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

describe("writeCaBundle", () => {
  it("holds the public roots and the active certificate, and no key", async () => {
    await takeUpEgressCa(ca);

    const bundle = (await writeCaBundle(deps))._unsafeUnwrap();

    expect(bundle.generation).toBe(1);
    const pem = await readFile(bundle.path, "utf8");
    expect(pem).toContain(rootCertificates[0]);
    expect(pem.endsWith("\ncert-1\n")).toBe(true);
    expect(pem).not.toContain("key-1");
  });

  it("trusts both generations of a rotation, in a file of its own", async () => {
    await takeUpEgressCa(ca);
    const before = (await writeCaBundle(deps))._unsafeUnwrap();
    (await rotateEgressCa(ca))._unsafeUnwrap();

    const during = (await writeCaBundle(deps))._unsafeUnwrap();
    await takeUpEgressCa(ca);
    const after = (await writeCaBundle(deps))._unsafeUnwrap();

    expect([before, during, after].map(({ generation }) => generation)).toEqual([1, 2, 2]);
    expect(await tailOf(before.path)).toBe("cert-1");
    expect(await tailOf(during.path)).toBe("cert-1\ncert-2");
    expect(await tailOf(after.path)).toBe("cert-2");
  });

  it("writes one file once, however many sessions ask at a time", async () => {
    await takeUpEgressCa(ca);

    const bundles = await Promise.all(Array.from({ length: 4 }, () => writeCaBundle(deps)));

    expect(new Set(bundles.map((bundle) => bundle._unsafeUnwrap().path)).size).toBe(1);
    expect(await readdir(deps.dir)).toHaveLength(1);
  });

  it("is readable by a container's uid, in a directory closed to other users", async () => {
    await takeUpEgressCa(ca);
    const { path } = (await writeCaBundle(deps))._unsafeUnwrap();

    expect((await stat(path)).mode & 0o777).toBe(0o444);
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
  });

  it("refuses a directory another user can enter", async () => {
    await takeUpEgressCa(ca);
    await mkdir(deps.dir);
    await chmod(deps.dir, 0o755);

    await expect(writeCaBundle(deps)).rejects.toThrow("has mode 755, not 700");
  });

  it("throws when a generation's secret is missing", async () => {
    await takeUpEgressCa(ca);
    const secretsStore = mock<SecretsStore>();
    secretsStore.getSecret.mockResolvedValue(undefined);

    await expect(writeCaBundle({ ...deps, secretsStore })).rejects.toThrow(
      /^the secret .+ is missing$/,
    );
    await expect(readdir(deps.dir)).rejects.toThrow("ENOENT");
  });

  it("has no bundle before a proxy minted a CA", async () => {
    expect((await writeCaBundle(deps))._unsafeUnwrapErr()).toEqual({ kind: "no_active_ca" });
  });
});

/** What the bundle holds after the public roots. */
async function tailOf(path: string): Promise<string> {
  const pem = await readFile(path, "utf8");
  return pem.slice(pem.lastIndexOf("-----END CERTIFICATE-----") + 25).trim();
}
