import * as p from "@clack/prompts";
import { ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addModelRouting } from "../../agent/provider/add-model-routing.js";
import { type DiscoveredModel, discoverModels } from "../../agent/provider/discover-models.js";
import { buildWizardDeps, resetClackPrompts } from "../../test/wizard.js";
import { stepAddModelToExisting } from "./llm-models.js";

vi.mock("@clack/prompts", async () =>
  (await import("../../test/clack-prompts-mock.js")).clackPromptsMock(),
);

vi.mock("../../agent/provider/discover-models.js", () => ({ discoverModels: vi.fn() }));

vi.mock("../../agent/provider/add-model-routing.js", async () => {
  const { ok: added } = await import("neverthrow");
  return { addModelRouting: vi.fn().mockResolvedValue(added({ id: "row-1", position: 0 })) };
});

beforeEach(() => {
  resetClackPrompts();
});

/** Picks `model` out of the provider's list, and returns the route it stored. */
async function pick(model: DiscoveredModel): Promise<unknown> {
  const deps = buildWizardDeps();
  const provider = {
    id: "p-1",
    name: "openrouter",
    type: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
  } as const;
  deps.agentStore.getProvider.mockResolvedValue({ ...provider, secretId: "s-1", attrs: {} });
  deps.agentStore.listAllModelProviders.mockResolvedValue([]);
  deps.secretsStore.getSecretById.mockResolvedValue("sk-or-test-1234567890");
  vi.mocked(discoverModels).mockResolvedValueOnce(ok([model]));
  vi.mocked(p.select).mockResolvedValueOnce("p-1"); // which provider
  vi.mocked(p.autocomplete).mockResolvedValueOnce(model.id);
  vi.mocked(p.confirm).mockResolvedValueOnce(false); // add another?

  await stepAddModelToExisting(deps, [provider]);

  expect(vi.mocked(addModelRouting)).toHaveBeenCalledOnce();
  return vi.mocked(addModelRouting).mock.calls[0]?.[1];
}

describe("the limits stored for a discovered model", () => {
  const ROUTE = { model: "vendor/model", providerId: "p-1", userSelectable: true };

  it.each([
    ["keep an output limit that leaves room", 200_000, 8_000, 8_000],
    ["cap one as large as the window", 200_000, 200_000, 50_000],
    ["cap the output of a model that lists no limit", 200_000, undefined, 50_000],
  ])("%s", async (_, contextWindow, reported, stored) => {
    const route = await pick({
      id: "vendor/model",
      contextWindow,
      ...(reported !== undefined && { maxOutputTokens: reported }),
    });

    expect(route).toEqual({ ...ROUTE, contextWindow, maxOutputTokens: stored });
  });

  it.each<[string, Omit<DiscoveredModel, "id">]>([
    ["is too small and lists no output limit", { contextWindow: 8_192 }],
    ["lists neither", {}],
  ])("are none when it %s", async (_, limits) => {
    expect(await pick({ id: "vendor/model", ...limits })).toEqual(ROUTE);
  });

  // `vendor/model` is in no catalog, so its window resolves to 128,000 tokens.
  it.each<[string, Omit<DiscoveredModel, "id">, number]>([
    ["a small one", { maxOutputTokens: 1_024 }, 1_024],
    ["one above the default", { maxOutputTokens: 8_000 }, 8_000],
    ["one as large as the resolved window, capped", { maxOutputTokens: 128_000 }, 32_000],
    [
      "one of a model whose window is too small",
      { contextWindow: 8_192, maxOutputTokens: 1_024 },
      1_024,
    ],
  ])("keep an output limit without a usable window: %s", async (_, limits, stored) => {
    const route = await pick({ id: "vendor/model", ...limits });

    expect(route).toEqual({ ...ROUTE, maxOutputTokens: stored });
  });

  it("take the catalog's output limit for a known model that lists none", async () => {
    const route = await pick({ id: "openai/gpt-4o", contextWindow: 128_000 });

    expect(route).toEqual({
      ...ROUTE,
      model: "openai/gpt-4o",
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    });
  });

  it("keep an output limit under the one the catalog gives the model", async () => {
    const route = await pick({ id: "openai/gpt-4o", maxOutputTokens: 8_000 });

    expect(route).toEqual({ ...ROUTE, model: "openai/gpt-4o", maxOutputTokens: 8_000 });
  });
});
