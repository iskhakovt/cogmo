import { describe, expect, it, vi } from "vitest";
import { ProviderProtocolError } from "../../llm/errors.js";
import { constantResolver, ProviderConfigError } from "../../llm/resolver.js";
import { expectDefined } from "../../test/assertions.js";
import { mockMemoryProvider, mockProvider, mockVoiceBundle } from "../../test/factories.js";
import { recordProviderFailures } from "./provider-failure.js";

function httpError(status: number): Error {
  return Object.assign(new Error(`status ${status}: the user's words echoed back`), { status });
}

const COUNT = { model: "model", system: "", messages: [] };

/** A recorder whose counts all fail with `thrown`. */
async function failingCount(thrown: unknown) {
  const failures = recordProviderFailures();
  const resolve = failures.resolver(
    constantResolver(mockProvider({ countTokens: vi.fn().mockRejectedValue(thrown) })),
  );
  const { provider } = await resolve("model");
  const rethrown = await provider.countTokens(COUNT).then(
    () => undefined,
    (e: unknown) => e,
  );
  return { failures, rethrown };
}

describe("recordProviderFailures", () => {
  it.each([
    { thrown: httpError(503), kind: "provider_unavailable", status: 503 },
    { thrown: httpError(429), kind: "provider_unavailable", status: 429 },
    { thrown: httpError(408), kind: "provider_unavailable", status: 408 },
    { thrown: httpError(425), kind: "provider_unavailable", status: 425 },
    { thrown: new Error("socket hang up"), kind: "provider_unavailable", status: null },
    { thrown: httpError(401), kind: "auth", status: 401 },
    { thrown: httpError(403), kind: "auth", status: 403 },
    { thrown: httpError(402), kind: "billing", status: 402 },
    { thrown: httpError(400), kind: "bad_request", status: 400 },
    { thrown: httpError(413), kind: "bad_request", status: 413 },
    { thrown: new ProviderProtocolError("garbled", undefined), kind: "bad_request", status: null },
    { thrown: "a bare string", kind: "bad_request", status: null },
  ])("records a count failing with $thrown as $kind", async ({ thrown, kind, status }) => {
    const { failures } = await failingCount(thrown);

    expect(failures.first()).toEqual({ kind, status, firstCount: false });
  });

  it("rethrows a plain error naming only the kind and status", async () => {
    const { rethrown } = await failingCount(httpError(402));

    expect(rethrown).toBeInstanceOf(Error);
    expect(rethrown).toMatchObject({
      message: "provider call failed: billing (HTTP 402)",
      type: "billing",
      httpStatus: 402,
    });
    expect(rethrown).not.toHaveProperty("status");
    expect(expectDefined(rethrown, "rethrown")).not.toHaveProperty("cause", expect.anything());
  });

  it("keeps the first failure", async () => {
    const failures = recordProviderFailures();
    const countTokens = vi
      .fn()
      .mockRejectedValueOnce(httpError(402))
      .mockRejectedValueOnce(httpError(503));
    const { provider } = await failures.resolver(constantResolver(mockProvider({ countTokens })))(
      "model",
    );

    await expect(provider.countTokens(COUNT)).rejects.toThrow();
    await expect(provider.countTokens(COUNT)).rejects.toThrow();

    expect(failures.first()).toEqual({ kind: "billing", status: 402, firstCount: false });
  });

  it.each([
    { n: 1, firstCount: true },
    { n: 2, firstCount: false },
  ])(
    "records whether a failing count is the view's first (count $n)",
    async ({ n, firstCount }) => {
      const failures = recordProviderFailures();
      const { provider } = await failures.resolver(
        constantResolver(mockProvider({ countTokens: vi.fn().mockRejectedValue(httpError(413)) })),
      )("model");

      await expect(failures.viewCount(n, () => provider.countTokens(COUNT))).rejects.toThrow();

      expect(failures.first()).toEqual({ kind: "bad_request", status: 413, firstCount });
    },
  );

  it("marks no failure after the view's first count returned", async () => {
    const failures = recordProviderFailures();
    const countTokens = vi.fn().mockResolvedValueOnce(10).mockRejectedValueOnce(httpError(413));
    const { provider } = await failures.resolver(constantResolver(mockProvider({ countTokens })))(
      "model",
    );

    await expect(failures.viewCount(1, () => provider.countTokens(COUNT))).resolves.toBe(10);
    await expect(provider.countTokens(COUNT)).rejects.toThrow();

    expect(failures.first()).toMatchObject({ firstCount: false });
  });

  it("owns the errors it threw for failures it recorded, and no other", async () => {
    const failures = recordProviderFailures();
    const { provider } = await failures.resolver(
      constantResolver(
        mockProvider({
          countTokens: vi.fn().mockRejectedValue(httpError(402)),
          chat: vi.fn().mockRejectedValue(httpError(503)),
        }),
      ),
    )("model");

    const counted = await provider.countTokens(COUNT).catch((error: unknown) => error);
    const chatted = await provider.chat(COUNT).catch((error: unknown) => error);

    expect(failures.owns(counted)).toBe(true);
    expect(failures.owns(chatted)).toBe(false);
    expect(failures.owns(new Error("provider call failed: billing (HTTP 402)"))).toBe(false);
    expect(failures.owns("provider call failed")).toBe(false);
  });

  it("rethrows a failed chat plain without recording it", async () => {
    const failures = recordProviderFailures();
    const { provider } = await failures.resolver(
      constantResolver(mockProvider({ chat: vi.fn().mockRejectedValue(httpError(401)) })),
    )("model");

    await expect(provider.chat(COUNT)).rejects.toThrow("provider call failed: auth (HTTP 401)");
    expect(failures.first()).toBeNull();
  });

  it("records a route with no usable configuration as auth", async () => {
    const failures = recordProviderFailures();
    const resolve = failures.resolver(() =>
      Promise.reject(new ProviderConfigError("no key for the user's route")),
    );

    await expect(resolve("model")).rejects.toThrow("provider call failed: auth");
    expect(failures.first()).toEqual({ kind: "auth", status: null, firstCount: false });
  });

  it("passes any other resolution error unchanged, unrecorded", async () => {
    const failures = recordProviderFailures();
    const cause = new Error("database unreachable");

    await expect(failures.resolver(() => Promise.reject(cause))("model")).rejects.toBe(cause);
    expect(failures.first()).toBeNull();
  });

  it("records a transcription's failure", async () => {
    const failures = recordProviderFailures();
    const bundle = expectDefined(
      failures.voice(
        mockVoiceBundle({
          stt: { name: "openai", stt: vi.fn().mockRejectedValue(httpError(401)) },
        }),
      ),
      "bundle",
    );

    await expect(
      bundle.stt.provider.stt({ audio: Buffer.from([]), mediaType: "audio/ogg" }),
    ).rejects.toThrow("provider call failed: auth (HTTP 401)");
    expect(failures.first()).toMatchObject({ kind: "auth" });
  });

  it("leaves a missing bundle missing", () => {
    expect(recordProviderFailures().voice(undefined)).toBeUndefined();
  });

  it("rethrows a memory failure plain without recording it", async () => {
    const failures = recordProviderFailures();
    const memory = failures.memory(
      mockMemoryProvider({ recall: vi.fn().mockRejectedValue(httpError(500)) }),
    );

    await expect(memory.recall("bank", "the user's question")).rejects.toThrow(
      "provider call failed: provider_unavailable (HTTP 500)",
    );
    expect(failures.first()).toBeNull();
  });
});
