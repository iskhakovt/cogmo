import { describe, expect, it, vi } from "vitest";
import { ProviderProtocolError } from "../../llm/errors.js";
import { constantResolver, ProviderConfigError } from "../../llm/resolver.js";
import { assertInstanceOf } from "../../test/assertions.js";
import { mockProvider, mockVoiceBundle } from "../../test/factories.js";
import { classifyingResolver, classifyingVoice, ProviderFailure } from "./provider-failure.js";

function httpError(status: number): Error {
  return Object.assign(new Error(`status ${status}`), { status });
}

async function failureOf(call: Promise<unknown>): Promise<ProviderFailure> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  assertInstanceOf(error, ProviderFailure);
  return error;
}

describe("classifyingResolver", () => {
  it("tags a count's failure with its kind and keeps the error as its cause", async () => {
    const cause = httpError(402);
    const resolve = classifyingResolver(
      constantResolver(mockProvider({ countTokens: vi.fn().mockRejectedValue(cause) })),
    );
    const { provider } = await resolve("model");

    const failure = await failureOf(
      provider.countTokens({ model: "model", system: "", messages: [] }),
    );

    expect(failure.kind).toBe("billing");
    expect(failure.cause).toBe(cause);
  });

  it("tags a protocol failure as bad_request, which no retry clears", async () => {
    const resolve = classifyingResolver(
      constantResolver(
        mockProvider({
          chat: vi.fn().mockRejectedValue(new ProviderProtocolError("garbled", undefined)),
        }),
      ),
    );
    const { provider } = await resolve("model");

    const failure = await failureOf(provider.chat({ model: "model", system: "", messages: [] }));

    expect(failure.kind).toBe("bad_request");
  });

  it("tags a route with no usable configuration as auth", async () => {
    const resolve = classifyingResolver(() => Promise.reject(new ProviderConfigError("no key")));

    expect((await failureOf(resolve("model"))).kind).toBe("auth");
  });

  it("passes any other resolution error unchanged", async () => {
    const cause = new Error("database unreachable");
    const resolve = classifyingResolver(() => Promise.reject(cause));

    await expect(resolve("model")).rejects.toBe(cause);
  });
});

describe("classifyingVoice", () => {
  it("tags a transcription's failure with its kind", async () => {
    const bundle = classifyingVoice(
      mockVoiceBundle({ stt: { name: "openai", stt: vi.fn().mockRejectedValue(httpError(401)) } }),
    );
    if (bundle === undefined) throw new Error("no bundle");

    const failure = await failureOf(
      bundle.stt.provider.stt({ audio: Buffer.from([]), mediaType: "audio/ogg", model: "m" }),
    );

    expect(failure.kind).toBe("auth");
  });

  it("leaves a missing bundle missing", () => {
    expect(classifyingVoice(undefined)).toBeUndefined();
  });
});
