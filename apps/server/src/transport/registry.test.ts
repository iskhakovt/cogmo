import * as R from "remeda";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { CodingStreamingRegistry } from "../agent/coding/streaming-registry.js";
import { logger } from "../logger.js";
import type { SkillRunner } from "../skills/runner.js";
import type { SkillDraftStore } from "../skills/store/drafts.js";
import type { SkillStore } from "../skills/store/index.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { expectDefined } from "../test/assertions.js";
import {
  fakeRunInTx,
  mockAdapter,
  mockAgentStore,
  mockAttachmentStore,
  mockSecretsStore,
  mockStreamingAdapter,
  mockTransportStore,
} from "../test/factories.js";
import type { AdapterModule, AdapterSetupResult } from "./adapter-module.js";
import type { WebStreamRegistry } from "./adapters/web/stream-registry.js";
import { DirectAppendQueue } from "./direct/append-queue.js";
import { DirectReplySignal } from "./direct/reply-signal.js";
import { type RegistryDeps, resolveCredentialSecrets, startChannels } from "./registry.js";
import type { ChannelRow } from "./store/index.js";
import { createTransport, type Transport } from "./transport.js";

const modules = vi.hoisted(() => ({
  alpha: {
    channelType: "alpha",
    setup: vi.fn<AdapterModule["setup"]>(),
    renderOutput: (markdown: string) => ({ text: `<alpha>${markdown}` }),
  },
  beta: { channelType: "beta", setup: vi.fn<AdapterModule["setup"]>() },
}));

vi.mock("./adapters/index.js", () => ({
  adaptersByType: new Map([
    ["alpha", modules.alpha],
    ["beta", modules.beta],
  ]),
}));

vi.mock("./transport.js", () => ({ createTransport: vi.fn() }));

function channel(id: string, type: string, credentials: ChannelRow["credentials"]): ChannelRow {
  return { id, type, credentials, identityMode: "fixed" };
}

function registryDeps(
  channels: ReadonlyArray<ChannelRow>,
  overrides?: Partial<RegistryDeps>,
): RegistryDeps {
  return {
    defaultUserId: "user-1",
    defaultProfileId: "profile-1",
    runInTx: fakeRunInTx,
    transportStore: mockTransportStore({
      getAllChannels: vi.fn().mockResolvedValue(channels),
    }),
    agentStore: mockAgentStore(),
    publisher: mock<EventPublisher>(),
    owedEvents: mock<OwedEventStore>(),
    owedRelay: mock<OwedEventRelay>(),
    attachments: mockAttachmentStore(),
    directReplySignal: new DirectReplySignal(),
    directAppendQueue: new DirectAppendQueue(),
    idleTimeoutMs: 60_000,
    boundary: { promptTimeoutMs: 60_000, minUserTurns: 1 },
    secretsStore: mockSecretsStore(),
    ...overrides,
  };
}

/** The `AdapterDeps` the module's nth `setup` call received. */
function setupDeps(setup: Mock<AdapterModule["setup"]>, n: number) {
  return expectDefined(setup.mock.calls[n], `setup call ${n}`)[0];
}

beforeEach(() => {
  vi.mocked(createTransport).mockImplementation(() => mock<Transport>());
  modules.alpha.setup.mockReset();
  modules.beta.setup.mockReset();
});

describe("startChannels", () => {
  it("returns empty results when there are no channel rows", async () => {
    const result = await startChannels(registryDeps([]));

    expect(result).toEqual({ adapters: [], unsupported: [], adapterMap: new Map() });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("tells each adapter to turn link previews off once a private profile exists", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });
    const hasPrivateProfile = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await startChannels(
      registryDeps([channel("ch-1", "alpha", {})], {
        agentStore: mockAgentStore({ hasPrivateProfile }),
      }),
    );
    const { linkPreviewsOff } = setupDeps(modules.alpha.setup, 0);

    expect(await linkPreviewsOff()).toBe(false);
    expect(await linkPreviewsOff()).toBe(true);
  });

  it("sets up one adapter per row, in row order, and collects what each returns", async () => {
    const alphaOne: AdapterSetupResult = { adapter: mockAdapter() };
    const alphaTwo: AdapterSetupResult = { adapter: mockAdapter() };
    const betaOne: AdapterSetupResult = { adapter: mockStreamingAdapter() };
    modules.alpha.setup.mockResolvedValueOnce(alphaOne).mockResolvedValueOnce(alphaTwo);
    modules.beta.setup.mockResolvedValueOnce(betaOne);

    const result = await startChannels(
      registryDeps([
        channel("ch-1", "alpha", {}),
        channel("ch-2", "beta", {}),
        channel("ch-3", "alpha", {}),
      ]),
    );

    const setupCalls = [modules.alpha.setup, modules.beta.setup].flatMap((setup) =>
      setup.mock.calls.map(([deps], i) => ({
        channelId: deps.channelId,
        order: expectDefined(setup.mock.invocationCallOrder[i], "call order"),
      })),
    );
    expect(R.sortBy(setupCalls, (c) => c.order).map((c) => c.channelId)).toEqual([
      "ch-1",
      "ch-2",
      "ch-3",
    ]);
    expect(result.adapters).toEqual([
      { channelType: "alpha", channelId: "ch-1", adapter: alphaOne.adapter },
      { channelType: "beta", channelId: "ch-2", adapter: betaOne.adapter },
      { channelType: "alpha", channelId: "ch-3", adapter: alphaTwo.adapter },
    ]);
    expect(result.unsupported).toEqual([]);
    expect([...result.adapterMap.keys()]).toEqual(["ch-1", "ch-2", "ch-3"]);
    expect(result.adapterMap.get("ch-1")).toEqual({
      adapter: alphaOne.adapter,
      renderOutput: modules.alpha.renderOutput,
    });
    expect(result.adapterMap.get("ch-2")).toEqual({
      adapter: betaOne.adapter,
      renderOutput: undefined,
    });
    expect(result.adapterMap.get("ch-3")?.adapter).toBe(alphaTwo.adapter);
  });

  it("hands each adapter a Transport built for its own channel", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });

    await startChannels(registryDeps([channel("ch-1", "alpha", {}), channel("ch-2", "alpha", {})]));

    expect(vi.mocked(createTransport).mock.calls.map(([deps]) => deps.channelId)).toEqual([
      "ch-1",
      "ch-2",
    ]);
    const [first, second] = vi.mocked(createTransport).mock.results.map((r) => r.value);
    expect(first).not.toBe(second);
    expect(setupDeps(modules.alpha.setup, 0).channelId).toBe("ch-1");
    expect(setupDeps(modules.alpha.setup, 0).transport).toBe(first);
    expect(setupDeps(modules.alpha.setup, 1).channelId).toBe("ch-2");
    expect(setupDeps(modules.alpha.setup, 1).transport).toBe(second);
  });

  it("reports a row whose type this build has no adapter for, and still starts the rest", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const started: AdapterSetupResult = { adapter: mockAdapter() };
      modules.alpha.setup.mockResolvedValue(started);

      const result = await startChannels(
        registryDeps([channel("dc-1", "discord", {}), channel("ch-1", "alpha", {})]),
      );

      expect(result.unsupported).toEqual([{ channelType: "discord", channelId: "dc-1" }]);
      expect(result.adapters).toEqual([
        { channelType: "alpha", channelId: "ch-1", adapter: started.adapter },
      ]);
      expect([...result.adapterMap.keys()]).toEqual(["ch-1"]);
      expect(createTransport).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { type: "discord", channelId: "dc-1" },
        "unknown channel type",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("resolves secret references in the credentials before the adapter sees them", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });
    const secretsStore = mockSecretsStore({
      getSecret: vi.fn().mockResolvedValue("plain-token"),
    });

    await startChannels(
      registryDeps(
        [channel("ch-1", "alpha", { tokenSecretName: "bot_token", apiRoot: "https://api" })],
        { secretsStore },
      ),
    );

    expect(secretsStore.getSecret).toHaveBeenCalledWith(expect.anything(), "bot_token");
    expect(setupDeps(modules.alpha.setup, 0).credentials).toEqual({
      token: "plain-token",
      apiRoot: "https://api",
    });
  });

  it("rejects on a missing secret without setting up that channel or any after it", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });

    await expect(
      startChannels(
        registryDeps([
          channel("ch-1", "alpha", {}),
          channel("ch-2", "beta", { tokenSecretName: "missing" }),
          channel("ch-3", "alpha", {}),
        ]),
      ),
    ).rejects.toThrow(/secret "missing" but it was not found/);

    expect(modules.alpha.setup).toHaveBeenCalledTimes(1);
    expect(modules.beta.setup).not.toHaveBeenCalled();
  });

  it("rejects when an adapter's setup fails, without setting up the channels after it", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });
    modules.beta.setup.mockRejectedValue(new Error("bad token"));

    await expect(
      startChannels(
        registryDeps([
          channel("ch-1", "alpha", {}),
          channel("ch-2", "beta", {}),
          channel("ch-3", "alpha", {}),
        ]),
      ),
    ).rejects.toThrow("bad token");

    expect(modules.alpha.setup).toHaveBeenCalledTimes(1);
  });

  it("hands the Transport every store its skills and skill drafts read", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });
    const wired = {
      codingStore: mock<CodingStore>(),
      skillRunner: mock<SkillRunner>(),
      skillStore: mock<SkillStore>(),
      skillDraftStore: mock<SkillDraftStore>(),
    };

    await startChannels(registryDeps([channel("ch-1", "alpha", {})], wired));

    const [passed] = expectDefined(vi.mocked(createTransport).mock.calls[0], "createTransport");
    expect(passed).toMatchObject(wired);
  });

  it("leaves optional wiring out when its deps are absent", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });
    const deps = registryDeps([channel("ch-1", "alpha", {})], {
      codingStore: mock<CodingStore>(),
    });

    await startChannels(deps);

    const adapterDeps = setupDeps(modules.alpha.setup, 0);
    expect(adapterDeps).not.toHaveProperty("codingProgress");
    expect(adapterDeps).not.toHaveProperty("webStream");
  });

  it("passes coding progress and the web stream when their deps are present", async () => {
    modules.alpha.setup.mockResolvedValue({ adapter: mockAdapter() });
    const codingStore = mock<CodingStore>();
    const streamingRegistry = mock<Pick<CodingStreamingRegistry, "subscribe">>();
    const webStream = mock<WebStreamRegistry>();
    const deps = registryDeps([channel("ch-1", "alpha", {})], {
      codingStore,
      codingStreamingRegistry: streamingRegistry,
      webStream,
    });

    await startChannels(deps);

    const adapterDeps = setupDeps(modules.alpha.setup, 0);
    expect(adapterDeps.codingProgress).toEqual({
      runInTx: deps.runInTx,
      codingStore,
      streamingRegistry,
    });
    expect(adapterDeps.webStream).toBe(webStream);
  });
});

describe("resolveCredentialSecrets", () => {
  it("resolves SecretName fields to their plaintext values", async () => {
    const store = mockSecretsStore({
      getSecret: vi.fn().mockResolvedValue("actual-token-value"),
    });

    const result = await resolveCredentialSecrets(
      { tokenSecretName: "telegram_bot_token", apiRoot: "https://custom.api" },
      store,
      fakeRunInTx,
    );

    expect(result).toEqual({ token: "actual-token-value", apiRoot: "https://custom.api" });
    expect(store.getSecret).toHaveBeenCalledWith(expect.anything(), "telegram_bot_token");
  });

  it("throws when a referenced secret is not found", async () => {
    const store = mockSecretsStore({
      getSecret: vi.fn().mockResolvedValue(null),
    });

    await expect(
      resolveCredentialSecrets({ tokenSecretName: "missing_secret" }, store, fakeRunInTx),
    ).rejects.toThrow(/secret "missing_secret" but it was not found/);
  });

  it("passes through non-object credentials unchanged", async () => {
    const store = mockSecretsStore();
    expect(await resolveCredentialSecrets("plain-string", store, fakeRunInTx)).toBe("plain-string");
    expect(await resolveCredentialSecrets(null, store, fakeRunInTx)).toBeNull();
    expect(await resolveCredentialSecrets(42, store, fakeRunInTx)).toBe(42);
  });

  it("passes through credentials with no SecretName fields unchanged", async () => {
    const store = mockSecretsStore();
    const creds = { token: "raw-value", apiRoot: "https://api" };
    const result = await resolveCredentialSecrets(creds, store, fakeRunInTx);
    expect(result).toEqual(creds);
    expect(store.getSecret).not.toHaveBeenCalled();
  });

  it("handles empty object", async () => {
    const store = mockSecretsStore();
    expect(await resolveCredentialSecrets({}, store, fakeRunInTx)).toEqual({});
  });
});
