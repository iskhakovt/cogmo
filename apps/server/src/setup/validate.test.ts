import { afterEach, describe, expect, it, vi } from "vitest";
import { asyncIterableOf, asyncIterableThrowing } from "../test/factories.js";
import {
  type ValidationResult,
  validateAnthropicKey,
  validateClaudeCodeOauthToken,
  validateDaytonaApiKey,
  validateGitHubPat,
  validateHindsight,
  validateOpenAICompatibleKey,
  validateTavilyKey,
  validateTelegramToken,
} from "./validate.js";

// Daytona SDK mock — keep the real typed-error classes (the validator
// branches on `instanceof DaytonaAuthenticationError` etc.) and stub
// only the `Daytona` constructor so `.list()` is controllable per test.
// `vi.hoisted` because `vi.mock` is hoisted to the top of the module:
// state and class declared inline would be in the temporal dead zone
// when the factory runs.
const { daytonaListMock, daytonaDisposeMock, daytonaConstructMock, daytonaConfigCalls } =
  vi.hoisted(() => ({
    daytonaListMock: vi.fn(),
    daytonaDisposeMock: vi.fn(),
    daytonaConstructMock: vi.fn(),
    daytonaConfigCalls: [] as Array<unknown>,
  }));
vi.mock("@daytona/sdk", async () => {
  const actual = await vi.importActual<typeof import("@daytona/sdk")>("@daytona/sdk");
  // `new Daytona(config)` must work, so the mock has to be constructible —
  // a class fits, while `vi.fn().mockImplementation(() => obj)` does not.
  class MockDaytona {
    list = daytonaListMock;
    // The real client is `AsyncDisposable` and its constructor opens an
    // authenticated event-stream socket, so the validator disposes it.
    [Symbol.asyncDispose] = daytonaDisposeMock;
    constructor(config: { apiKey?: string }) {
      daytonaConfigCalls.push(config);
      daytonaConstructMock(config);
      // Mirrors the real constructor: credentials are checked before any
      // request goes out, so a blank key with no env fallback throws
      // synchronously rather than surfacing as an API rejection.
      if (!config.apiKey) {
        throw new actual.DaytonaAuthenticationError("Authentication credentials not found.");
      }
    }
  }
  return { ...actual, Daytona: MockDaytona };
});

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

describe("validateTelegramToken", () => {
  it("returns valid with bot username on success", async () => {
    vi.stubGlobal("fetch", mockFetch(200, { ok: true, result: { username: "cogmo_bot" } }));
    const result = await validateTelegramToken("123:ABC");
    expect(result.valid).toBe(true);
    expect(result.meta?.botUsername).toBe("cogmo_bot");
  });

  it("returns invalid on 401", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const result = await validateTelegramToken("bad-token");
    expect(result.valid).toBe(false);
  });
});

describe("validateTavilyKey", () => {
  it("returns valid on 200", async () => {
    vi.stubGlobal("fetch", mockFetch(200));
    const result = await validateTavilyKey("tvly-test");
    expect(result.valid).toBe(true);
  });

  it("returns invalid on 401", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const result = await validateTavilyKey("bad");
    expect(result).toEqual({ valid: false, error: "Invalid API key" });
  });
});

describe("validateGitHubPat", () => {
  it("returns valid with login + id on 200", async () => {
    vi.stubGlobal("fetch", mockFetch(200, { login: "cogmo-bot", id: 12345 }));
    const result = await validateGitHubPat("ghp_test");
    expect(result.valid).toBe(true);
    expect(result.meta?.login).toBe("cogmo-bot");
    // `id` is stringified in the meta so JSON round-trips don't lose
    // precision on >32-bit numerics.
    expect(result.meta?.id).toBe("12345");
  });

  it("calls api.github.com/user with the bearer header", async () => {
    const f = mockFetch(200, { login: "x", id: 1 });
    vi.stubGlobal("fetch", f);
    await validateGitHubPat("ghp_test");
    expect(f).toHaveBeenCalledWith(
      "https://api.github.com/user",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer ghp_test" }),
      }),
    );
  });

  it("returns invalid on 401", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const result = await validateGitHubPat("bad");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/401/);
  });

  it("returns invalid on 403 mentioning both scope + rate-limit possibilities", async () => {
    vi.stubGlobal("fetch", mockFetch(403));
    const result = await validateGitHubPat("scoped-too-narrow");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/scopes/i);
    expect(result.error).toMatch(/rate-limited/i);
  });

  it("returns invalid when /user response is missing login", async () => {
    vi.stubGlobal("fetch", mockFetch(200, { id: 12345 }));
    const result = await validateGitHubPat("pat");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/login/);
  });

  it("returns invalid when /user response is missing id", async () => {
    vi.stubGlobal("fetch", mockFetch(200, { login: "cogmo-bot" }));
    const result = await validateGitHubPat("pat");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/id/);
  });

  it("returns error on network failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("ECONNREFUSED"));
    const result = await validateGitHubPat("pat");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });
});

describe("validateDaytonaApiKey", () => {
  afterEach(() => {
    daytonaListMock.mockReset();
    daytonaDisposeMock.mockReset();
    daytonaConstructMock.mockReset();
    daytonaConfigCalls.length = 0;
  });

  it("returns a result when SDK construction throws a non-Error", async () => {
    daytonaConstructMock.mockImplementation(() => {
      throw null;
    });
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result).toEqual({ valid: false, error: "Daytona client setup failed: null" });
  });

  it("returns valid on success", async () => {
    daytonaListMock.mockImplementation(() => asyncIterableOf([]));
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result.valid).toBe(true);
  });

  it("disposes the throwaway client on the success path", async () => {
    // The constructor opens an authenticated event-stream socket, so a
    // wizard run that validates once still has to close one.
    daytonaListMock.mockImplementation(() => asyncIterableOf([]));
    await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(daytonaDisposeMock).toHaveBeenCalledTimes(1);
  });

  it("disposes the throwaway client after a rejected key", async () => {
    // The retry loop — operator fixes a typo and validates again — is
    // exactly where an undisposed client per attempt accumulates.
    const { DaytonaAuthenticationError } = await import("@daytona/sdk");
    daytonaListMock.mockImplementation(() =>
      asyncIterableThrowing(new DaytonaAuthenticationError("nope")),
    );
    await validateDaytonaApiKey("bad_key_abcdef0123456789");
    expect(daytonaDisposeMock).toHaveBeenCalledTimes(1);
  });

  it("returns a result rather than rejecting when SDK construction throws", async () => {
    // The wizard renders `error` next to a "Save anyway?" prompt and the
    // non-interactive validator collects it into a failure list — neither
    // guards against a rejected promise, so a synchronous constructor
    // throw must not escape as one.
    const result = await validateDaytonaApiKey("");
    expect(result.valid).toBe(false);
    expect(result.error).toBe("Daytona client setup failed: Authentication credentials not found.");
  });

  it("skips disposal when construction never produced a client", async () => {
    await validateDaytonaApiKey("");
    expect(daytonaDisposeMock).not.toHaveBeenCalled();
  });

  it("returns invalid on DaytonaAuthenticationError", async () => {
    const { DaytonaAuthenticationError } = await import("@daytona/sdk");
    daytonaListMock.mockImplementation(() =>
      asyncIterableThrowing(new DaytonaAuthenticationError("nope")),
    );
    const result = await validateDaytonaApiKey("bad_key_abcdef0123456789");
    expect(result).toEqual({ valid: false, error: "API key rejected (401 Unauthorized)" });
  });

  it("returns invalid on DaytonaAuthorizationError naming the org pin", async () => {
    const { DaytonaAuthorizationError } = await import("@daytona/sdk");
    daytonaListMock.mockImplementation(() =>
      asyncIterableThrowing(new DaytonaAuthorizationError("forbidden")),
    );
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/403/);
    expect(result.error).toMatch(/organization/i);
  });

  it("returns invalid on connection failure", async () => {
    const { DaytonaConnectionError } = await import("@daytona/sdk");
    daytonaListMock.mockImplementation(() =>
      asyncIterableThrowing(new DaytonaConnectionError("ECONNREFUSED")),
    );
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("surfaces DaytonaRateLimitError via the base-class arm so retries during setup are obvious", async () => {
    const { DaytonaRateLimitError } = await import("@daytona/sdk");
    daytonaListMock.mockImplementation(() =>
      asyncIterableThrowing(new DaytonaRateLimitError("Rate limit exceeded (60/min)")),
    );
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result.valid).toBe(false);
    expect(result.error).toBe("Daytona API error: Rate limit exceeded (60/min)");
  });

  it("surfaces an arbitrary DaytonaError subclass via the base-class arm", async () => {
    const { DaytonaTimeoutError } = await import("@daytona/sdk");
    daytonaListMock.mockImplementation(() =>
      asyncIterableThrowing(new DaytonaTimeoutError("request timed out")),
    );
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result.valid).toBe(false);
    expect(result.error).toBe("Daytona API error: request timed out");
  });

  it("forwards apiUrl + organizationId to the Daytona constructor", async () => {
    daytonaListMock.mockImplementation(() => asyncIterableOf([]));
    await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789", {
      apiUrl: "https://daytona.example.com/api",
      organizationId: "org-7",
    });
    expect(daytonaConfigCalls).toEqual([
      {
        apiKey: "dtn_test_api_key_abcdef0123456789",
        apiUrl: "https://daytona.example.com/api",
        organizationId: "org-7",
      },
    ]);
  });
});

describe("validateHindsight", () => {
  it("returns valid on 200", async () => {
    vi.stubGlobal("fetch", mockFetch(200));
    const result = await validateHindsight("http://localhost:8888");
    expect(result.valid).toBe(true);
  });

  it("returns error on connection failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("ECONNREFUSED"));
    const result = await validateHindsight("http://localhost:8888");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("returns invalid with the status when /health returns non-2xx", async () => {
    vi.stubGlobal("fetch", mockFetch(503));
    const result = await validateHindsight("http://localhost:8888");
    expect(result).toEqual({ valid: false, error: "Health check returned 503" });
  });
});

describe("validateClaudeCodeOauthToken", () => {
  const validateClaudeCodeOauthToken = async (token: string) =>
    (await import("./validate.js")).validateClaudeCodeOauthToken(token);

  it("returns valid when /v1/models returns 200", async () => {
    vi.stubGlobal("fetch", mockFetch(200));
    const result = await validateClaudeCodeOauthToken("sk-ant-oauth-token-very-long");
    expect(result).toEqual({ valid: true });
  });

  it("returns invalid with a 401-specific message on 401", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const result = await validateClaudeCodeOauthToken("sk-ant-bad-token");
    expect(result).toEqual({ valid: false, error: "Token rejected (401 Unauthorized)" });
  });

  it("surfaces an unexpected status code in the error message", async () => {
    vi.stubGlobal("fetch", mockFetch(503));
    const result = await validateClaudeCodeOauthToken("sk-ant-token");
    expect(result).toEqual({ valid: false, error: "Unexpected response: 503" });
  });

  it("returns error on connection failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("ECONNRESET"));
    const result = await validateClaudeCodeOauthToken("sk-ant-token");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("ECONNRESET");
  });
});

describe("validate* small uncovered branches", () => {
  it("validateAnthropicKey: surfaces unexpected status (non-401, non-2xx)", async () => {
    vi.stubGlobal("fetch", mockFetch(500));
    const { validateAnthropicKey: v } = await import("./validate.js");
    const result = await v("key");
    expect(result).toEqual({ valid: false, error: "Unexpected response: 500" });
  });

  it("validateOpenAICompatibleKey: 401 → invalid", async () => {
    vi.stubGlobal("fetch", mockFetch(401));
    const { validateOpenAICompatibleKey: v } = await import("./validate.js");
    const result = await v("key", "https://example.com/v1");
    expect(result).toEqual({ valid: false, error: "Invalid API key" });
  });

  it("validateOpenAICompatibleKey: surfaces unexpected status", async () => {
    vi.stubGlobal("fetch", mockFetch(502));
    const { validateOpenAICompatibleKey: v } = await import("./validate.js");
    const result = await v("key", "https://example.com/v1");
    expect(result).toEqual({ valid: false, error: "Unexpected response: 502" });
  });

  it("validateOpenAICompatibleKey: catch returns connection failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("nope"));
    const { validateOpenAICompatibleKey: v } = await import("./validate.js");
    const result = await v("key", "https://example.com/v1");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("nope");
  });

  it("validateTelegramToken: catch returns connection failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("dns"));
    const { validateTelegramToken: v } = await import("./validate.js");
    const result = await v("token");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("dns");
  });

  it("validateTelegramToken: ok:false body returned by Telegram → invalid", async () => {
    vi.stubGlobal(
      "fetch",
      () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: false }) }) as never,
    );
    const { validateTelegramToken: v } = await import("./validate.js");
    const result = await v("token");
    expect(result).toEqual({ valid: false, error: "Telegram API returned ok: false" });
  });

  it("validateTavilyKey: surfaces unexpected status", async () => {
    vi.stubGlobal("fetch", mockFetch(503));
    const { validateTavilyKey: v } = await import("./validate.js");
    const result = await v("key");
    expect(result).toEqual({ valid: false, error: "Unexpected response: 503" });
  });

  it("validateTavilyKey: catch returns connection failure", async () => {
    vi.stubGlobal("fetch", mockFetchError("eai"));
    const { validateTavilyKey: v } = await import("./validate.js");
    const result = await v("key");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("eai");
  });

  it("validateDaytonaApiKey: non-Daytona Error falls through to Unexpected error arm", async () => {
    daytonaListMock.mockImplementation(() => asyncIterableThrowing(new Error("plain js error")));
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/Unexpected error: plain js error/);
  });

  it("validateDaytonaApiKey: a non-Error throw is stringified in the Unexpected error arm", async () => {
    daytonaListMock.mockImplementation(() => asyncIterableThrowing("socket hang up"));
    const result = await validateDaytonaApiKey("dtn_test_api_key_abcdef0123456789");
    expect(result).toEqual({ valid: false, error: "Unexpected error: socket hang up" });
  });
});

describe("validate* fetch validators: a non-Error rejection", () => {
  const validators: ReadonlyArray<[string, () => Promise<ValidationResult>]> = [
    ["validateAnthropicKey", () => validateAnthropicKey("key")],
    ["validateOpenAICompatibleKey", () => validateOpenAICompatibleKey("key", "https://x.test/v1")],
    ["validateTelegramToken", () => validateTelegramToken("token")],
    ["validateTavilyKey", () => validateTavilyKey("key")],
    ["validateGitHubPat", () => validateGitHubPat("pat")],
    ["validateClaudeCodeOauthToken", () => validateClaudeCodeOauthToken("token")],
    ["validateHindsight", () => validateHindsight("http://localhost:8888")],
  ];

  it.each(validators)("%s: stringifies a thrown string", async (_name, validate) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue("socket hang up"));
    expect(await validate()).toEqual({ valid: false, error: "Connection failed: socket hang up" });
  });

  it.each(validators)("%s: returns a result for a null rejection", async (_name, validate) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(null));
    expect(await validate()).toEqual({ valid: false, error: "Connection failed: null" });
  });

  it.each(validators)("%s: keeps a non-Error's string message", async (_name, validate) => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue({ message: "socket hang up" }));
    expect(await validate()).toEqual({ valid: false, error: "Connection failed: socket hang up" });
  });

  it("keeps a thrown function's string message", async () => {
    const thrown = Object.assign(() => {}, { message: "socket hang up" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(thrown));
    expect(await validateHindsight("http://localhost:8888")).toEqual({
      valid: false,
      error: "Connection failed: socket hang up",
    });
  });

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const unprintable: ReadonlyArray<[string, unknown]> = [
    ["a null-prototype object", Object.create(null)],
    [
      "a throwing message getter",
      Object.defineProperty({}, "message", {
        get: () => {
          throw new Error("getter");
        },
      }),
    ],
    [
      "a proxy whose traps throw",
      new Proxy(
        {},
        {
          has: () => {
            throw new Error("has");
          },
          get: () => {
            throw new Error("get");
          },
        },
      ),
    ],
    ["a revoked proxy", revoked.proxy],
  ];

  describe.each(validators)("%s", (_name, validate) => {
    it.each(unprintable)("returns a result for %s", async (_shape, thrown) => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(thrown));
      expect(await validate()).toEqual({
        valid: false,
        error: "Connection failed: unprintable thrown value",
      });
    });
  });
});
