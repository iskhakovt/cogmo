import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type KeyValidation,
  validateAnthropicKey,
  validateOpenAICompatibleKey,
  validateProviderKey,
} from "./validate-provider-key.js";

function mockFetch(status: number, body?: unknown) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

function mockFetchError(message: string) {
  return vi.fn().mockRejectedValue(new Error(message));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("validateAnthropicKey", () => {
  it("returns valid on 200", async () => {
    vi.stubGlobal("fetch", mockFetch(200));
    const result = await validateAnthropicKey("sk-ant-test");
    expect(result.valid).toBe(true);
  });

  it("returns invalid on 401", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const result = await validateAnthropicKey("bad-key");
    expect(result).toEqual({ valid: false, error: "Invalid API key" });
  });

  it("returns error on network failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("ECONNREFUSED"));
    const result = await validateAnthropicKey("sk-ant-test");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("uses custom base URL", async () => {
    const f = mockFetch(200);
    vi.stubGlobal("fetch", f);
    await validateAnthropicKey("key", "https://custom.api.com");
    expect(f).toHaveBeenCalledWith(
      "https://custom.api.com/v1/models",
      expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "key" }) }),
    );
  });
});

describe("validateOpenAICompatibleKey", () => {
  it("returns valid on 200", async () => {
    vi.stubGlobal("fetch", mockFetch(200));
    const result = await validateOpenAICompatibleKey("key", "https://openrouter.ai/api/v1");
    expect(result.valid).toBe(true);
  });

  it("strips trailing slash from base URL", async () => {
    const f = mockFetch(200);
    vi.stubGlobal("fetch", f);
    await validateOpenAICompatibleKey("key", "https://api.openai.com/v1/");
    expect(f).toHaveBeenCalledWith("https://api.openai.com/v1/models", expect.any(Object));
  });
});

describe("validateProviderKey", () => {
  it("checks an openai_compatible endpoint at its base URL", async () => {
    const f = mockFetch(200);
    vi.stubGlobal("fetch", f);
    const checked = await validateProviderKey({
      type: "openai_compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "key",
    });
    expect(checked).toEqual({ valid: true });
    expect(f).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", expect.anything());
  });

  it("refuses an openai_compatible endpoint with no base URL, calling nothing", async () => {
    const f = mockFetch(200);
    vi.stubGlobal("fetch", f);
    expect(await validateProviderKey({ type: "openai_compatible", apiKey: "key" })).toEqual({
      valid: false,
      error: "openai_compatible providers require a base URL",
    });
    expect(f).not.toHaveBeenCalled();
  });

  it("checks an anthropic key at the SDK's default host", async () => {
    const f = mockFetch(200);
    vi.stubGlobal("fetch", f);
    await validateProviderKey({ type: "anthropic", apiKey: "key" });
    expect(f).toHaveBeenCalledWith("https://api.anthropic.com/v1/models", expect.anything());
  });
});

describe("unexpected answers", () => {
  it("validateAnthropicKey: surfaces unexpected status (non-401, non-2xx)", async () => {
    vi.stubGlobal("fetch", mockFetch(500));
    const result = await validateAnthropicKey("key");
    expect(result).toEqual({ valid: false, error: "Unexpected response: 500" });
  });

  it("validateOpenAICompatibleKey: 401 → invalid", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const result = await validateOpenAICompatibleKey("key", "https://example.com/v1");
    expect(result).toEqual({ valid: false, error: "Invalid API key" });
  });

  it("validateOpenAICompatibleKey: surfaces unexpected status", async () => {
    vi.stubGlobal("fetch", mockFetch(502));
    const result = await validateOpenAICompatibleKey("key", "https://example.com/v1");
    expect(result).toEqual({ valid: false, error: "Unexpected response: 502" });
  });

  it("validateOpenAICompatibleKey: catch returns connection failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("nope"));
    const result = await validateOpenAICompatibleKey("key", "https://example.com/v1");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("nope");
  });
});

describe("a non-Error rejection", () => {
  const checks: ReadonlyArray<[string, () => Promise<KeyValidation>]> = [
    ["validateAnthropicKey", () => validateAnthropicKey("key")],
    ["validateOpenAICompatibleKey", () => validateOpenAICompatibleKey("key", "https://x.test/v1")],
  ];

  it.each(checks)("%s: returns a result for a value with no text", async (_name, check) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.create(null)));
    expect(await check()).toEqual({
      valid: false,
      error: "Connection failed: unprintable thrown value",
    });
  });
});
