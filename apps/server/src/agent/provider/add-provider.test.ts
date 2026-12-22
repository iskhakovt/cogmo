import { err, ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { CacheDialect } from "../../llm/cache-dialect.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../../secrets/encryption.js";
import { DrizzleSecretsStore, type SecretsStore } from "../../secrets/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase } from "../../test/pglite.js";
import { type AgentStore, DrizzleAgentStore } from "../store/index.js";
import { addProvider } from "./add-provider.js";

const FAKE_TX = { __mockTx: true } as never;

vi.mock("../../setup/validate.js", () => ({
  validateAnthropicKey: vi.fn().mockResolvedValue({ valid: true }),
  validateOpenAICompatibleKey: vi.fn().mockResolvedValue({ valid: true }),
}));

interface StubSetup {
  putSecret?: ReturnType<typeof vi.fn>;
  markValidated?: ReturnType<typeof vi.fn>;
  createProvider?: ReturnType<typeof vi.fn>;
}

function makeDeps(opts: StubSetup = {}) {
  const putSecret = opts.putSecret ?? vi.fn().mockResolvedValue({ id: "secret-1" });
  const markValidated = opts.markValidated ?? vi.fn().mockResolvedValue(undefined);
  const createProvider = opts.createProvider ?? vi.fn().mockResolvedValue(ok({ id: "provider-1" }));

  const secretsStore = { putSecret, markValidated } as unknown as SecretsStore;
  const agentStore = { createProvider } as unknown as AgentStore;

  // runInTx invokes its callback synchronously with the fake tx — the
  // assertion that everything runs under one tx hinges on tracking how
  // many times runInTx itself is called.
  const runInTx = vi.fn().mockImplementation((cb) => cb(FAKE_TX));

  return { agentStore, secretsStore, runInTx, putSecret, markValidated, createProvider };
}

describe("addProvider — transaction atomicity", () => {
  it("runs putSecret + markValidated + createProvider inside a single transaction", async () => {
    const deps = makeDeps();
    await addProvider(deps, {
      name: "anthropic",
      type: "anthropic",
      apiKey: "sk-ant-test-1234567890",
    });
    // One runInTx wraps all three store writes — otherwise the bot's
    // concern fires: a failing createProvider would leave the secret
    // orphaned with no provider pointer.
    expect(deps.runInTx).toHaveBeenCalledTimes(1);
    expect(deps.putSecret).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({ name: "llm_provider:anthropic" }),
    );
    expect(deps.markValidated).toHaveBeenCalledWith(FAKE_TX, "llm_provider:anthropic");
    expect(deps.createProvider).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({
        name: "anthropic",
        type: "anthropic",
        secretId: "secret-1",
      }),
    );
  });

  it("returns a taken name as an Err from the same transaction", async () => {
    const createProvider = vi
      .fn()
      .mockResolvedValue(err({ kind: "llm_provider_name_taken", name: "anthropic" }));
    const deps = makeDeps({ createProvider });

    const result = await addProvider(deps, {
      name: "anthropic",
      type: "anthropic",
      apiKey: "sk-ant-test-1234567890",
    });

    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "llm_provider_name_taken",
      name: "anthropic",
    });
    expect(deps.runInTx).toHaveBeenCalledTimes(1);
  });

  it("takes a validation the caller already has instead of checking the key live", async () => {
    const { validateOpenAICompatibleKey } = await import("../../setup/validate.js");
    const deps = makeDeps();

    const result = await addProvider(deps, {
      name: "openrouter",
      type: "openai_compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test-1234567890",
      validation: { valid: true },
    });

    expect(validateOpenAICompatibleKey).not.toHaveBeenCalled();
    expect(expectOk(result).validation).toEqual({ valid: true });
    expect(deps.markValidated).toHaveBeenCalledWith(FAKE_TX, "llm_provider:openrouter");
  });

  it("skips markValidated when the live key validation fails", async () => {
    const { validateAnthropicKey } = await import("../../setup/validate.js");
    vi.mocked(validateAnthropicKey).mockResolvedValueOnce({
      valid: false,
      error: "Invalid API key",
    });
    const deps = makeDeps();
    const result = await addProvider(deps, {
      name: "anthropic",
      type: "anthropic",
      apiKey: "sk-ant-bad-1234567890",
    });
    expect(expectOk(result).validation.valid).toBe(false);
    expect(deps.markValidated).not.toHaveBeenCalled();
    // putSecret + createProvider still run — the wizard prompts "save
    // anyway?" semantics live at the caller, not in this domain function.
    expect(deps.putSecret).toHaveBeenCalled();
    expect(deps.createProvider).toHaveBeenCalled();
  });
});

describe("addProvider — names already in use", () => {
  let runInTx: Transactor;
  let close: () => Promise<void>;
  const key = deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/secrets-at-rest/v1");
  const secretsStore = new DrizzleSecretsStore(key);
  const agentStore = new DrizzleAgentStore();

  beforeAll(async () => {
    ({ tx: runInTx, close } = await createTestDatabase());
  });

  afterAll(async () => {
    await close();
  });

  it("returns an Err and keeps the existing provider's key", async () => {
    const deps = { runInTx, agentStore, secretsStore };
    const args = { name: "claude", type: "anthropic", validation: { valid: true } } as const;
    expectOk(await addProvider(deps, { ...args, apiKey: "sk-ant-first-1234567890" }));

    const second = await addProvider(deps, { ...args, apiKey: "sk-ant-second-1234567890" });

    expect(second._unsafeUnwrapErr()).toEqual({ kind: "llm_provider_name_taken", name: "claude" });
    expect(await runInTx((tx) => secretsStore.getSecret(tx, "llm_provider:claude"))).toBe(
      "sk-ant-first-1234567890",
    );
    expect(await runInTx((tx) => agentStore.listProviders(tx))).toHaveLength(1);
  });

  it.each(["fal", "tavily"])(
    "keeps the %s tool's key when a provider takes its name",
    async (name) => {
      const tool = { name: `${name}_api_key`, plaintext: "tool-key" };
      await runInTx((tx) => secretsStore.putSecret(tx, tool));

      const args = { name, type: "anthropic", validation: { valid: true } } as const;
      const { secretId } = expectOk(
        await addProvider({ runInTx, agentStore, secretsStore }, { ...args, apiKey: "llm-key" }),
      );

      expect(await runInTx((tx) => secretsStore.getSecret(tx, tool.name))).toBe("tool-key");
      expect(await runInTx((tx) => secretsStore.getSecretById(tx, secretId))).toBe("llm-key");
    },
  );
});

describe("addProvider — cache dialect", () => {
  async function storedAttrs(args: {
    type: "anthropic" | "openai_compatible";
    baseUrl?: string;
    cacheDialect?: CacheDialect;
  }): Promise<unknown> {
    const deps = makeDeps();
    await addProvider(deps, { name: "p", apiKey: "sk-test-1234567890", ...args });
    const call = expectDefined(deps.createProvider.mock.calls[0], "createProvider call");
    return call[1].attrs;
  }

  it.each([
    ["https://openrouter.ai/api/v1", "openrouter"],
    ["https://api.openai.com/v1", "openai"],
    ["https://api.x.ai/v1", "xai"],
    ["https://api.deepseek.com/v1", "none"],
  ] as const)("derives %s → %s from the base URL's host", async (baseUrl, cacheDialect) => {
    expect(await storedAttrs({ type: "openai_compatible", baseUrl })).toEqual({ cacheDialect });
  });

  it("stores an explicit dialect over the derived one", async () => {
    expect(
      await storedAttrs({
        type: "openai_compatible",
        baseUrl: "https://gateway.internal/openrouter/v1",
        cacheDialect: "openrouter",
      }),
    ).toEqual({ cacheDialect: "openrouter" });
  });

  it("gives an anthropic row no dialect", async () => {
    expect(await storedAttrs({ type: "anthropic" })).toEqual({});
  });
});
