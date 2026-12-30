import * as p from "@clack/prompts";
import { ok as added, err as failed } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addModelRouting } from "../../agent/provider/add-model-routing.js";
import { discoverModels } from "../../agent/provider/discover-models.js";
import { expectDefined, runClackValidate } from "../../test/assertions.js";
import { buildWizardDeps, resetClackPrompts } from "../../test/wizard.js";
import { stepConfigureProvider } from "./llm-provider.js";
import { WizardCancelled } from "./step.js";

vi.mock("@clack/prompts", async () =>
  (await import("../../test/clack-prompts-mock.js")).clackPromptsMock(),
);

const { addProviderSpy, validateSpy } = vi.hoisted(() => ({
  addProviderSpy: vi.fn(),
  validateSpy: vi.fn(),
}));

vi.mock("../../agent/provider/add-provider.js", () => ({
  addProvider: addProviderSpy,
  validateProviderKey: validateSpy,
}));

vi.mock("../../agent/provider/discover-models.js", async () => {
  const { ok: found } = await import("neverthrow");
  return { discoverModels: vi.fn().mockResolvedValue(found([])) };
});

vi.mock("../../agent/provider/add-model-routing.js", async () => {
  const { ok: found } = await import("neverthrow");
  return { addModelRouting: vi.fn().mockResolvedValue(found({ id: "row-1", position: 0 })) };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetClackPrompts();
  addProviderSpy.mockReset();
  validateSpy.mockReset().mockResolvedValue({ valid: true });
});

describe("stepConfigureProvider", () => {
  it("'keep' returns without touching addProvider or stepAdd*", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([
      { id: "p-1", name: "anthropic", type: "anthropic", baseUrl: null, secretId: "s" } as never,
    ]);
    vi.mocked(p.select).mockResolvedValueOnce("keep");

    await stepConfigureProvider(deps);

    expect(addProviderSpy).not.toHaveBeenCalled();
  });

  it("'replace' deletes every existing provider once the new key is accepted", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([
      { id: "p-1", name: "anthropic", type: "anthropic", baseUrl: null, attrs: {} },
      { id: "p-2", name: "openrouter", type: "openai_compatible", baseUrl: null, attrs: {} },
    ]);
    deps.agentStore.listAllModelProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: { valid: true } }));
    vi.mocked(p.select).mockResolvedValueOnce("replace").mockResolvedValueOnce("openrouter");
    vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");
    vi.mocked(p.text).mockResolvedValueOnce("m"); // model id
    vi.mocked(p.confirm).mockResolvedValueOnce(false); // try another?

    await stepConfigureProvider(deps);

    expect(deps.agentStore.deleteProvider.mock.calls.map(([, id]) => id)).toEqual(["p-1", "p-2"]);
    const lastDelete = expectDefined(deps.agentStore.deleteProvider.mock.invocationCallOrder[1]);
    expect(addProviderSpy.mock.invocationCallOrder[0]).toBeGreaterThan(lastDelete);
  });

  it("'replace' keeps the existing providers when the operator cancels", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([
      { id: "p-1", name: "anthropic", type: "anthropic", baseUrl: null, attrs: {} },
    ]);
    vi.mocked(p.select).mockResolvedValueOnce("replace");
    vi.mocked(p.select).mockResolvedValueOnce(Symbol.for("clack:cancel") as unknown as string);
    vi.mocked(p.isCancel).mockReturnValueOnce(false).mockReturnValueOnce(true);

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);

    expect(deps.agentStore.deleteProvider).not.toHaveBeenCalled();
  });

  it("provider-type select followed by cancel throws WizardCancelled", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]); // no existing providers
    vi.mocked(p.select).mockResolvedValueOnce(Symbol.for("clack:cancel") as unknown as string);
    vi.mocked(p.isCancel).mockReturnValueOnce(true);

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);
  });

  it("validates API key length via the validator callback", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: { valid: true } }));
    vi.mocked(p.select).mockResolvedValueOnce("anthropic"); // provider type
    vi.mocked(p.password).mockResolvedValueOnce("very-long-api-key-here-12345");
    // bail-out on the discover/add-model select chain
    vi.mocked(p.select).mockResolvedValueOnce(Symbol.for("clack:cancel") as unknown as string);
    vi.mocked(p.isCancel).mockReturnValueOnce(false).mockReturnValueOnce(true);

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);

    const passCall = vi.mocked(p.password).mock.calls[0]?.[0];
    expect(runClackValidate(passCall?.validate, "")).toMatch(/too short/);
    expect(runClackValidate(passCall?.validate, "short")).toMatch(/too short/);
    expect(runClackValidate(passCall?.validate, "a long enough api key")).toBeUndefined();
  });

  it("gives the openrouter type the openrouter cache dialect", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: { valid: true } }));
    vi.mocked(p.select).mockResolvedValueOnce("openrouter"); // provider type
    vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");
    // Discovery finds no models, so the model id is a `p.text` prompt; cancelling it bails out.
    vi.mocked(p.isCancel)
      .mockReturnValueOnce(false) // provider type
      .mockReturnValueOnce(false) // API key
      .mockReturnValueOnce(true); // model id

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);
    expect(vi.mocked(p.text)).toHaveBeenCalledOnce();

    expect(addProviderSpy).toHaveBeenCalledWith(deps, {
      name: "openrouter",
      type: "openai_compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test-1234567890",
      cacheDialect: "openrouter",
      validation: { valid: true },
    });
  });

  describe("a key that fails its check", () => {
    const REFUSED = { valid: false, error: "HTTP 401" };

    function refusedKey(deps: ReturnType<typeof buildWizardDeps>, saveAnyway: boolean): void {
      validateSpy.mockResolvedValue(REFUSED);
      addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: REFUSED }));
      deps.agentStore.listAllModelProviders.mockResolvedValue([]);
      vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");
      vi.mocked(p.confirm).mockResolvedValueOnce(saveAnyway).mockResolvedValueOnce(false);
    }

    it("isn't stored when the operator declines to save it", async () => {
      const deps = buildWizardDeps();
      deps.agentStore.listProviders.mockResolvedValue([]);
      vi.mocked(p.select).mockResolvedValueOnce("openrouter"); // provider type
      refusedKey(deps, false);

      await stepConfigureProvider(deps);

      expect(addProviderSpy).not.toHaveBeenCalled();
      expect(discoverModels).not.toHaveBeenCalled();
    });

    it("leaves the provider it was to replace", async () => {
      const deps = buildWizardDeps();
      deps.agentStore.listProviders.mockResolvedValue([
        { id: "p-1", name: "openrouter", type: "openai_compatible", baseUrl: null, attrs: {} },
      ]);
      vi.mocked(p.select).mockResolvedValueOnce("replace").mockResolvedValueOnce("openrouter");
      refusedKey(deps, false);

      await stepConfigureProvider(deps);

      expect(deps.agentStore.deleteProvider).not.toHaveBeenCalled();
    });

    it("is stored with its failed check when the operator saves it anyway", async () => {
      const deps = buildWizardDeps();
      deps.agentStore.listProviders.mockResolvedValue([]);
      vi.mocked(p.select).mockResolvedValueOnce("openrouter"); // provider type
      vi.mocked(p.text).mockResolvedValueOnce("m"); // model id
      refusedKey(deps, true);

      await stepConfigureProvider(deps);

      expect(addProviderSpy).toHaveBeenCalledExactlyOnceWith(
        deps,
        expect.objectContaining({ name: "openrouter", validation: REFUSED }),
      );
    });
  });

  it.each([
    ["caps an output limit that would leave no room", 200_000, 200_000, 50_000],
    ["keeps one that leaves room", 200_000, 8_000, 8_000],
  ])("%s when it stores a discovered model", async (_, contextWindow, reported, stored) => {
    const deps = buildWizardDeps();
    existingProvider(deps, []);
    vi.mocked(discoverModels).mockResolvedValueOnce(
      added([{ id: "vendor/model", contextWindow, maxOutputTokens: reported }]),
    );
    vi.mocked(p.autocomplete).mockResolvedValueOnce("vendor/model");
    vi.mocked(p.confirm).mockResolvedValueOnce(false); // add another?

    await stepConfigureProvider(deps);

    expect(vi.mocked(addModelRouting)).toHaveBeenCalledExactlyOnceWith(deps, {
      model: "vendor/model",
      providerId: "p-1",
      userSelectable: true,
      contextWindow,
      maxOutputTokens: stored,
    });
  });

  it("stores no limits for a discovered model too small for them", async () => {
    const deps = buildWizardDeps();
    existingProvider(deps, []);
    vi.mocked(discoverModels).mockResolvedValueOnce(
      added([{ id: "vendor/tiny", contextWindow: 8_000, maxOutputTokens: 8_000 }]),
    );
    vi.mocked(p.autocomplete).mockResolvedValueOnce("vendor/tiny");
    vi.mocked(p.confirm).mockResolvedValueOnce(false); // add another?

    await stepConfigureProvider(deps);

    expect(vi.mocked(addModelRouting)).toHaveBeenCalledExactlyOnceWith(deps, {
      model: "vendor/tiny",
      providerId: "p-1",
      userSelectable: true,
    });
  });

  it("reports a taken provider name and skips the model step", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(
      failed({ kind: "llm_provider_name_taken", name: "openrouter" }),
    );
    vi.mocked(p.select).mockResolvedValueOnce("openrouter"); // provider type
    vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");

    await stepConfigureProvider(deps);

    expect(vi.mocked(p.log.error)).toHaveBeenCalledWith(
      'Failed to add provider: a provider named "openrouter" already exists',
    );
    expect(discoverModels).not.toHaveBeenCalled();
    expect(vi.mocked(p.log.success)).not.toHaveBeenCalled();
  });

  function existingProvider(
    deps: ReturnType<typeof buildWizardDeps>,
    routes: ReadonlyArray<string>,
  ): void {
    const existing = { id: "p-1", name: "anthropic", type: "anthropic", baseUrl: null } as const;
    deps.agentStore.listProviders.mockResolvedValue([{ ...existing, attrs: {} }]);
    deps.agentStore.getProvider.mockResolvedValue({ ...existing, secretId: "s-1", attrs: {} });
    deps.agentStore.listAllModelProviders.mockResolvedValue(
      routes.map((model, position) => ({
        ...existing,
        model,
        secretId: "s-1",
        attrs: {},
        position,
        contextWindow: null,
        maxOutputTokens: null,
        extraBody: null,
        effort: null,
      })),
    );
    deps.secretsStore.getSecretById.mockResolvedValue("sk-ant-test-1234567890");
    vi.mocked(p.select)
      .mockResolvedValueOnce("add-model") // existing providers
      .mockResolvedValueOnce("p-1"); // which provider
  }

  it("reports a model already routed to an existing provider and offers more", async () => {
    const deps = buildWizardDeps();
    existingProvider(deps, ["claude-x"]);
    vi.mocked(addModelRouting).mockResolvedValueOnce(
      failed({ kind: "model_already_routed", model: "claude-x", providerId: "p-1" }),
    );
    vi.mocked(p.text).mockResolvedValueOnce("claude-x"); // model id
    vi.mocked(p.confirm).mockResolvedValueOnce(false); // add another?

    await stepConfigureProvider(deps);

    expect(vi.mocked(p.log.error)).toHaveBeenCalledWith(
      'Failed to register model: "claude-x" is already routed to this provider',
    );
    expect(vi.mocked(p.log.success)).not.toHaveBeenCalled();
    expect(vi.mocked(p.confirm)).toHaveBeenCalledWith({
      message: 'Add another model for "anthropic"?',
      initialValue: false,
    });
    expect(vi.mocked(p.log.warn)).not.toHaveBeenCalled();
  });

  it("offers another try and warns when a new provider is left without a route", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    deps.agentStore.listAllModelProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: { valid: true } }));
    vi.mocked(addModelRouting).mockResolvedValueOnce(
      failed({ kind: "model_position_out_of_range", model: "m", position: 2_147_483_648 }),
    );
    vi.mocked(p.select).mockResolvedValueOnce("openrouter"); // provider type
    vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");
    vi.mocked(p.text).mockResolvedValueOnce("m"); // model id
    vi.mocked(p.confirm).mockResolvedValueOnce(false); // try another?

    await stepConfigureProvider(deps);

    expect(vi.mocked(p.confirm)).toHaveBeenCalledWith({
      message: 'No model is routed to "openrouter". Try another?',
      initialValue: true,
    });
    expect(vi.mocked(p.log.warn)).toHaveBeenCalledWith(
      'No model is routed to "openrouter"; add one with `cogmo model add`.',
    );
  });

  it("registers a second model after a failed first add on a provider without routes", async () => {
    const deps = buildWizardDeps();
    existingProvider(deps, []);
    vi.mocked(addModelRouting).mockResolvedValueOnce(
      failed({ kind: "llm_provider_not_found", providerId: "p-1" }),
    );
    vi.mocked(p.text)
      .mockResolvedValueOnce("claude-x") // model id, refused
      .mockResolvedValueOnce("claude-y"); // model id
    vi.mocked(p.confirm)
      .mockResolvedValueOnce(true) // try another?
      .mockResolvedValueOnce(false); // add another?

    await stepConfigureProvider(deps);

    expect(vi.mocked(addModelRouting)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(p.log.success)).toHaveBeenCalledWith('Registered "claude-y" on "anthropic".');
    expect(vi.mocked(p.confirm).mock.calls[1]?.[0]).toEqual({
      message: "Add another?",
      initialValue: false,
    });
    expect(vi.mocked(p.log.warn)).not.toHaveBeenCalled();
  });

  it("falls back to typing the model id when discovery is unavailable", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: { valid: true } }));
    vi.mocked(discoverModels).mockResolvedValueOnce(
      failed({ kind: "unavailable", message: "returned 404" }),
    );
    vi.mocked(p.select).mockResolvedValueOnce("openrouter"); // provider type
    vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");
    vi.mocked(p.isCancel)
      .mockReturnValueOnce(false) // provider type
      .mockReturnValueOnce(false) // API key
      .mockReturnValueOnce(true); // model id

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);
    expect(vi.mocked(p.select)).toHaveBeenCalledOnce();
    expect(vi.mocked(p.text)).toHaveBeenCalledOnce();
  });

  it("offers retry / skip / abort when the endpoint rejects discovery", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    addProviderSpy.mockResolvedValue(added({ providerId: "p-new", validation: { valid: true } }));
    vi.mocked(discoverModels).mockResolvedValueOnce(
      failed({ kind: "rejected", message: "returned 401" }),
    );
    vi.mocked(p.select)
      .mockResolvedValueOnce("openrouter") // provider type
      .mockResolvedValueOnce("abort"); // discovery failed
    vi.mocked(p.password).mockResolvedValueOnce("sk-or-test-1234567890");

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);
    expect(vi.mocked(p.select).mock.calls[1]?.[0]?.message).toMatch(/Discovery failed/);
    expect(vi.mocked(p.text)).not.toHaveBeenCalled();
  });

  it("custom provider: prompts for base URL before API key", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    vi.mocked(p.select).mockResolvedValueOnce("custom"); // provider type
    vi.mocked(p.text).mockResolvedValueOnce("https://api.example.com/v1");
    // Cancel at the password prompt to bail out cleanly without driving
    // through addProvider / stepAddModelsForProvider.
    vi.mocked(p.password).mockResolvedValueOnce(Symbol.for("clack:cancel") as unknown as string);
    vi.mocked(p.isCancel)
      .mockReturnValueOnce(false) // select
      .mockReturnValueOnce(false) // text (URL)
      .mockReturnValueOnce(true); // password

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);

    expect(vi.mocked(p.text)).toHaveBeenCalledTimes(1);
    const textCall = vi.mocked(p.text).mock.calls[0]?.[0];
    expect(textCall?.message).toMatch(/Base URL/);
  });

  it("when no existing providers, no first select prompt is shown", async () => {
    const deps = buildWizardDeps();
    deps.agentStore.listProviders.mockResolvedValue([]);
    vi.mocked(p.select).mockResolvedValueOnce(Symbol.for("clack:cancel") as unknown as string);
    vi.mocked(p.isCancel).mockReturnValueOnce(true);

    await expect(stepConfigureProvider(deps)).rejects.toBeInstanceOf(WizardCancelled);

    // Only one select call should fire (the provider-type prompt), not two
    // (keep/replace/add then provider-type).
    expect(vi.mocked(p.select)).toHaveBeenCalledTimes(1);
    const selectMessage = vi.mocked(p.select).mock.calls[0]?.[0]?.message ?? "";
    expect(selectMessage).toMatch(/Choose your LLM provider/);
  });
});
