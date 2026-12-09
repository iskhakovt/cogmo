import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { runTeardown, TEARDOWN_STEP_TIMEOUT_MS } from "./teardown.js";

describe("runTeardown", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs every step after one fails, then throws naming each failure", async () => {
    vi.spyOn(logger, "error").mockReturnValue(undefined);
    const ran: string[] = [];
    const teardown = runTeardown([
      [
        "a",
        async () => {
          ran.push("a");
          throw new Error("a broke");
        },
      ],
      ["b", async () => ran.push("b")],
      [
        "c",
        async () => {
          ran.push("c");
          throw new Error("c broke");
        },
      ],
    ]);
    await expect(teardown).rejects.toThrow("teardown failed: a, c");
    expect(ran).toEqual(["a", "b", "c"]);
  });

  it("catches a step that throws before returning a promise", async () => {
    vi.spyOn(logger, "error").mockReturnValue(undefined);
    let laterRan = false;
    const teardown = runTeardown([
      [
        "sync",
        () => {
          throw new Error("thrown synchronously");
        },
      ],
      [
        "later",
        async () => {
          laterRan = true;
        },
      ],
    ]);
    await expect(teardown).rejects.toThrow("teardown failed: sync");
    expect(laterRan).toBe(true);
  });

  it("moves on from a step that hasn't settled within its bound", async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, "error").mockReturnValue(undefined);
    let laterRan = false;
    const teardown = runTeardown([
      ["hang", () => new Promise<never>(() => undefined)],
      [
        "later",
        async () => {
          laterRan = true;
        },
      ],
    ]);
    const settled = expect(teardown).rejects.toThrow("teardown failed: hang (timed out)");
    await vi.advanceTimersByTimeAsync(TEARDOWN_STEP_TIMEOUT_MS);
    await settled;
    expect(laterRan).toBe(true);
  });

  it("logs each failure with its step name", async () => {
    const error = vi.spyOn(logger, "error").mockReturnValue(undefined);
    const broke = new Error("broke");
    await expect(runTeardown([["volume v", () => Promise.reject(broke)]])).rejects.toThrow();
    expect(error).toHaveBeenCalledWith({ err: broke, step: "volume v" }, expect.any(String));
  });

  it("resolves when every step does", async () => {
    await expect(runTeardown([["a", async () => undefined]])).resolves.toBeUndefined();
  });
});
