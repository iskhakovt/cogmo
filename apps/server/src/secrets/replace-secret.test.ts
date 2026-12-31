import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../db/index.js";
import { serversNamingSecret } from "../mcp/secret-servers.js";
import { DrizzleMcpStore } from "../mcp/store/index.js";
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
const mcpStore = new DrizzleMcpStore();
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
  replaceSecret(
    {
      runInTx,
      secretsStore,
      isNamedByMcpServer: async (tx, secret) =>
        (await serversNamingSecret(tx, mcpStore, secret)).length > 0,
      readValue,
    },
    { name },
  );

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

  it("refuses a name that isn't stored before reading a value, naming those it can replace", async () => {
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
  ])("refuses %s, stored or not, before reading a value", async (name, kind) => {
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
    [err({ kind: "not_text" } as const), "not_text"],
  ])("keeps the old value when given %j", async (value, kind) => {
    await store(NAME, "old");
    expect((await replace(NAME, async () => value))._unsafeUnwrapErr()).toEqual({ kind });
    expect(await stored(NAME)).toBe("old");
  });

  it("leaves alone a secret stored anew under the name while the value was read", async () => {
    await store(NAME, "old");
    const refused = await replace(NAME, async () => {
      await runInTx((tx) => secretsStore.deleteSecret(tx, NAME));
      await store(NAME, "another's");
      return ok("new");
    });
    expect(refused.isErr()).toBe(true);
    expect(await stored(NAME)).toBe("another's");
  });

  it("creates no row for a secret deleted while the value was read", async () => {
    await store(NAME, "old");
    const refused = await replace(NAME, async () => {
      await runInTx((tx) => secretsStore.deleteSecret(tx, NAME));
      return ok("new");
    });
    expect(refused._unsafeUnwrapErr()).toEqual({ kind: "unknown_name", known: [] });
    expect(await stored(NAME)).toBeUndefined();
  });

  describe("a name with no row", () => {
    const addServer = (name: string) =>
      runInTx((tx) =>
        mcpStore.addServer(tx, {
          name: "mail",
          config: {
            transport: "http",
            url: "https://mail.example/mcp",
            headers: {
              Authorization: { kind: "secret", name },
              "X-Client": { kind: "literal", value: "mcp:mail:literal" },
            },
          },
          enabled: true,
        }),
      );

    it("is stored when an MCP server's config names it", async () => {
      await addServer("mcp:mail:authorization");

      const set = await replace("mcp:mail:authorization", async () => ok("Bearer x"));

      expect(set._unsafeUnwrap()).toEqual({ kind: "stored", owner: "mcp_server" });
      expect(await stored("mcp:mail:authorization")).toBe("Bearer x");
    });

    it("keeps the value another command stored under it meanwhile", async () => {
      await addServer("mcp:mail:authorization");

      const refused = await replace("mcp:mail:authorization", async () => {
        await store("mcp:mail:authorization", "another's");
        return ok("Bearer x");
      });

      expect(refused._unsafeUnwrapErr()).toEqual({ kind: "stored_meanwhile" });
      expect(await stored("mcp:mail:authorization")).toBe("another's");
    });

    it("is not stored once its server is removed meanwhile", async () => {
      const server = await addServer("mcp:mail:authorization");

      const refused = await replace("mcp:mail:authorization", async () => {
        await runInTx((tx) => mcpStore.removeServer(tx, server.id));
        return ok("Bearer x");
      });

      expect(refused._unsafeUnwrapErr()).toMatchObject({ kind: "unknown_name" });
      expect(await stored("mcp:mail:authorization")).toBeUndefined();
    });

    it.each(["skill:weather", "skill:9_a-b", `skill:${"a".repeat(64)}`])(
      "is stored when it is a skill's own: %s",
      async (name) => {
        const set = await replace(name, async () => ok("key"));

        expect(set._unsafeUnwrap()).toEqual({ kind: "stored", owner: "skill" });
        expect(await stored(name)).toBe("key");
        expect(await runInTx((tx) => secretsStore.getSecretMeta(tx, name))).toMatchObject({
          description: "Skill",
        });
      },
    );

    it("is replaced, once a skill's, like any other", async () => {
      await replace("skill:weather", async () => ok("old"));

      const set = await replace("skill:weather", async () => ok("new"));

      expect(set._unsafeUnwrap()).toEqual({ kind: "replaced" });
      expect(await stored("skill:weather")).toBe("new");
    });

    it("keeps a skill's value another command stored meanwhile", async () => {
      const refused = await replace("skill:weather", async () => {
        await store("skill:weather", "another's");
        return ok("key");
      });

      expect(refused._unsafeUnwrapErr()).toEqual({ kind: "stored_meanwhile" });
      expect(await stored("skill:weather")).toBe("another's");
    });

    it.each([
      "skill:",
      "skill:Weather",
      "skill:a b",
      "skill:-a",
      "skill:a:b",
      "skills:a",
      `skill:${"a".repeat(65)}`,
    ])("is refused, unread, when it isn't quite a skill's: %s", async (name) => {
      const readValue = vi.fn(async () => ok("x"));

      expect((await replace(name, readValue))._unsafeUnwrapErr()).toMatchObject({
        kind: "unknown_name",
      });
      expect(readValue).not.toHaveBeenCalled();
    });

    it.each([
      ["another key of the server", "mcp:mail:authorisation", "mcp:mail:authorization"],
      ["a literal value", "mcp:mail:literal", "mcp:mail:authorization"],
      ["a name outside the servers' own", "tavily_api_key", "tavily_api_key"],
    ])("is refused, unread, when it is %s", async (_case, name, referenced) => {
      await addServer(referenced);
      const readValue = vi.fn(async () => ok("x"));

      expect((await replace(name, readValue))._unsafeUnwrapErr()).toMatchObject({
        kind: "unknown_name",
      });
      expect(readValue).not.toHaveBeenCalled();
      expect(await stored(name)).toBeUndefined();
    });
  });
});
