import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../../../logger.js";
import { withoutContent } from "./without-content.js";

describe("withoutContent", () => {
  it("fails without the message of what it threw, and logs the error", async () => {
    const error = new Error('insert failed: params: "Lives in Berlin"');
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const thrown = await withoutContent("observeMemoryTurn", Promise.reject(error), null).catch(
      (e: unknown) => e,
    );

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      message: "observeMemoryTurn failed; the worker logged its error",
      nonRetryable: false,
    });
    expect(logged).toHaveBeenCalledWith(
      { err: error, step: "observeMemoryTurn" },
      "observer: step failed",
    );
    logged.mockRestore();
  });

  it("fails as a cancellation, without the thrown message, once the activity is cancelled", async () => {
    const cancel = new AbortController();
    cancel.abort();

    for (const error of [
      new DOMException("The operation was aborted.", "AbortError"),
      new Error("update failed: params: a turn's fact"),
    ]) {
      const thrown = await withoutContent(
        "observeMemoryTurn",
        Promise.reject(error),
        cancel.signal,
      ).catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(CancelledFailure);
      expect(String(thrown)).not.toContain("a turn's fact");
    }
  });

  it("passes a CancelledFailure, and a typed failure, unchanged", async () => {
    const cancelled = new CancelledFailure("cancelled");
    const typed = ApplicationFailure.create({ type: "config", message: "config" });

    for (const error of [cancelled, typed]) {
      const thrown = await withoutContent("observeMemoryTurn", Promise.reject(error), null).catch(
        (e: unknown) => e,
      );
      expect(thrown).toBe(error);
    }
  });
});
