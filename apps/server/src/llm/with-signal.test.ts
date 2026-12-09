import { describe, expect, it, vi } from "vitest";
import { mockProvider } from "../test/factories.js";
import type { ChatParams } from "./types.js";
import { withSignal } from "./with-signal.js";

const PARAMS: ChatParams = { model: "m", system: "", messages: [], maxTokens: 1 };

describe("withSignal", () => {
  it("passes the signal to every chat call", async () => {
    const provider = mockProvider();
    const controller = new AbortController();

    await withSignal(provider, controller.signal).chat(PARAMS);

    expect(provider.chat).toHaveBeenCalledWith(PARAMS, { signal: controller.signal });
  });

  it("aborts on either the given signal or a caller's own", async () => {
    const provider = mockProvider();
    const own = new AbortController();
    const caller = new AbortController();

    await withSignal(provider, own.signal).chat(PARAMS, { signal: caller.signal });
    const signal = vi.mocked(provider.chat).mock.calls[0]?.[1]?.signal;
    caller.abort();

    expect(signal?.aborted).toBe(true);
    expect(own.signal.aborted).toBe(false);
  });

  it("keeps the provider's name and its other calls", () => {
    const provider = mockProvider();

    const wrapped = withSignal(provider, new AbortController().signal);

    expect(wrapped.name).toBe(provider.name);
    expect(wrapped.attachmentLimits(1000)).toEqual(provider.attachmentLimits(1000));
  });
});
