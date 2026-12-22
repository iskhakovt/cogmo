import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../db/index.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "./encryption.js";
import { gitHubIdentitySecretName } from "./github.js";
import { egressCaSecretName, llmProviderSecretName } from "./names.js";
import { type ReplaceSecretDeps, replaceSecret } from "./replace-secret.js";
import { DrizzleSecretsStore } from "./store/index.js";

let db: Database;
let runInTx: Transactor;
let close: () => Promise<void>;

const NAME = llmProviderSecretName("anthropic");
const secretsStore = new DrizzleSecretsStore(
  deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/secrets-at-rest/v1"),
);

beforeAll(async () => {
  ({ db, tx: runInTx, close } = await createTestDatabase());
});

afterEach(() => truncateAll(db));

afterAll(() => close());

const store = (name: string, plaintext: string) =>
  runInTx((tx) => secretsStore.putSecret(tx, { name, plaintext, description: "a key" }));
const stored = (name: string) => runInTx((tx) => secretsStore.getSecret(tx, name));
const replace = (name: string, readValue: ReplaceSecretDeps["readValue"]) =>
  replaceSecret({ runInTx, secretsStore, readValue }, { name });

describe("replaceSecret", () => {
  it("replaces the value in the same row, unvalidated, and no other's", async () => {
    const { id } = await store(NAME, "old");
    await store("tavily_api_key", "other");
    await runInTx((tx) => secretsStore.markValidated(tx, NAME));

    expect((await replace(NAME, async () => ok(" new\nkey "))).isOk()).toBe(true);

    expect(await runInTx((tx) => secretsStore.getSecretById(tx, id))).toBe(" new\nkey ");
    expect(await runInTx((tx) => secretsStore.getSecretMeta(tx, NAME))).toEqual({
      id,
      name: NAME,
      description: "a key",
      validatedAt: null,
    });
    expect(await stored("tavily_api_key")).toBe("other");
  });

  it("refuses a name that isn't stored before asking for a value, naming those it can replace", async () => {
    await store(NAME, "old");
    await store("fal_api_key", "fal");
    await store(egressCaSecretName(1), "ca");
    await store(gitHubIdentitySecretName("default"), "{}");
    const readValue = vi.fn(async () => ok("new"));

    const refused = await replace("llm_provider:antropic", readValue);

    expect(refused._unsafeUnwrapErr()).toEqual({
      kind: "unknown_name",
      known: ["fal_api_key", NAME],
    });
    expect(readValue).not.toHaveBeenCalled();
    expect(await stored("llm_provider:antropic")).toBeUndefined();
  });

  it.each([
    [egressCaSecretName(1), "egress_ca"],
    [gitHubIdentitySecretName("default"), "github_identity"],
  ])("refuses %s, stored or not, before asking for a value", async (name, kind) => {
    const readValue = vi.fn(async () => ok("new"));
    expect((await replace(name, readValue))._unsafeUnwrapErr()).toEqual({ kind });

    await store(name, "old");
    expect((await replace(name, readValue))._unsafeUnwrapErr()).toEqual({ kind });

    expect(readValue).not.toHaveBeenCalled();
    expect(await stored(name)).toBe("old");
  });

  it.each([
    [ok(""), "empty_value"],
    [ok(" \n"), "empty_value"],
    [err({ kind: "cancelled" } as const), "cancelled"],
    [err({ kind: "several_lines" } as const), "several_lines"],
  ])("keeps the old value when given %j", async (value, kind) => {
    await store(NAME, "old");
    expect((await replace(NAME, async () => value))._unsafeUnwrapErr()).toEqual({ kind });
    expect(await stored(NAME)).toBe("old");
  });

  it("leaves alone a secret stored anew under the name while the value was typed", async () => {
    await store(NAME, "old");
    const refused = await replace(NAME, async () => {
      await runInTx((tx) => secretsStore.deleteSecret(tx, NAME));
      await store(NAME, "another's");
      return ok("new");
    });
    expect(refused.isErr()).toBe(true);
    expect(await stored(NAME)).toBe("another's");
  });

  it("creates no row for a secret deleted while the value was typed", async () => {
    await store(NAME, "old");
    const refused = await replace(NAME, async () => {
      await runInTx((tx) => secretsStore.deleteSecret(tx, NAME));
      return ok("new");
    });
    expect(refused._unsafeUnwrapErr()).toEqual({ kind: "unknown_name", known: [] });
    expect(await stored(NAME)).toBeUndefined();
  });
});
