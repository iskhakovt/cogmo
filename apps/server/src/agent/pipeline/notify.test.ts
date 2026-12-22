import { StepError, serializeError } from "inngest";
import { describe, expect, it, vi } from "vitest";
import { failedStatement } from "../../test/database-error.js";
import { fakeDurable } from "../../test/fake-durable.js";
import { captureLogLines } from "../../test/log-lines.js";
import { notifyAfterRetries } from "./notify.js";

describe("notifyAfterRetries", () => {
  it("delivers the notice inside the named step", async () => {
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const step = fakeDurable();

    await notifyAfterRetries(step, "notify-completed", { notifyConversation }, "conv-1", "done", {
      runId: "run-1",
    });

    expect(step.stepIds()).toEqual(["notify-completed"]);
    expect(notifyConversation).toHaveBeenCalledWith("conv-1", "done");
  });

  it("lets a failure escape the step body, so the step keeps its retries", async () => {
    const failure = new Error("session lookup failed");
    const notifyConversation = vi.fn().mockRejectedValue(failure);
    let bodyOutcome: unknown;
    const run = vi.fn(async (id: string, body: () => Promise<unknown>) => {
      bodyOutcome = await body().catch((e: unknown) => e);
      throw new StepError(id, bodyOutcome);
    });

    await expect(
      notifyAfterRetries({ run }, "notify", { notifyConversation }, "conv-1", "done", {
        runId: "run-1",
      }),
    ).resolves.toBeUndefined();
    // The body itself rejected: nothing inside the step swallowed the error.
    expect(bodyOutcome).toBe(failure);
  });

  it("swallows a step that failed permanently", async () => {
    const run = vi.fn().mockRejectedValue(new StepError("notify", new Error("gave up")));

    await expect(
      notifyAfterRetries({ run }, "notify", { notifyConversation: vi.fn() }, "conv-1", "done", {
        runId: "run-1",
      }),
    ).resolves.toBeUndefined();
  });

  it("logs a permanent failure without the text Inngest kept of a failed statement", async () => {
    const warnings = captureLogLines("warn");
    const failed = serializeError(failedStatement(["PLANTED-TEXT"], "23505"));
    const run = vi.fn().mockRejectedValue(new StepError("notify", failed));

    await notifyAfterRetries({ run }, "notify", { notifyConversation: vi.fn() }, "conv-1", "done", {
      runId: "run-1",
    });

    expect(warnings()).toEqual([
      expect.objectContaining({
        msg: "pipeline notice not delivered after retries",
        runId: "run-1",
        err: expect.objectContaining({ name: "StepError" }),
      }),
    ]);
    expect(JSON.stringify(warnings())).not.toContain("PLANTED");
  });

  it("rethrows anything that isn't a permanently failed step", async () => {
    const bug = new TypeError("step.run is not a function");
    const run = vi.fn().mockRejectedValue(bug);

    await expect(
      notifyAfterRetries({ run }, "notify", { notifyConversation: vi.fn() }, "conv-1", "done", {
        runId: "run-1",
      }),
    ).rejects.toBe(bug);
  });
});
