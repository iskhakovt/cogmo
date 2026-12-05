import { describe, expect, it } from "vitest";
import { buildBoundaryPendingEvent, buildBoundaryResolvedEvent } from "../../inngest/events.js";
import { runId } from "../../temporal/flow/dispatcher.js";
import { expectDefined } from "../../test/assertions.js";
import { boundaryFunctions } from "./functions.js";

const fn = (id: string) =>
  expectDefined(
    boundaryFunctions().find((f) => f.id === id),
    id,
  );

const pending = buildBoundaryPendingEvent({
  boundaryId: "b-1",
  channelId: "ch-1",
  platformAddress: "42",
  timeoutMs: 30_000,
});
const resolved = buildBoundaryResolvedEvent({
  boundaryId: "b-1",
  channelId: "ch-1",
  platformAddress: "42",
  promptMessageId: "9001",
  resolvedConversationId: "conv-1",
  reason: "user_resume",
  drainedInboundCount: 0,
});

describe("boundaryFunctions", () => {
  it("runs one waiter per hold, which the hold's resolution cancels", () => {
    const waiter = fn("boundary-waiter");
    expect(waiter.trigger).toBe("conversation/boundary/pending");
    expect(waiter.workflowType).toBe("boundaryWaiterWorkflow");
    // A second pending for the hold lands on the same run id.
    expect(runId(waiter, pending)).toBe("boundary-waiter:b-1");
    expect(runId(waiter, { ...pending, id: "another-id" })).toBe("boundary-waiter:b-1");
    // The cancel names that run.
    const cancelOn = expectDefined(waiter.cancelOn, "cancelOn");
    expect(cancelOn.event).toBe("conversation/boundary/resolved");
    expect(`${waiter.id}:${cancelOn.key(resolved)}`).toBe("boundary-waiter:b-1");
    expect(waiter.lane).toBeNull();
    expect(waiter.debounce).toBeNull();
  });

  it("scans for orphan holds every minute", () => {
    const janitor = fn("boundary-janitor");
    expect(janitor.workflowType).toBe("boundaryJanitorWorkflow");
    expect(janitor.cron).toEqual({ schedule: "* * * * *", paused: false });
    expect(janitor.trigger).toBeNull();
  });

  it("edits the prompt once per resolution, for every channel", () => {
    const prompt = fn("boundary-prompt-edit");
    expect(prompt.trigger).toBe("conversation/boundary/resolved");
    expect(prompt.workflowType).toBe("boundaryPromptEditWorkflow");
    expect(runId(prompt, resolved)).toBe("boundary-prompt-edit:boundary-resolved-b-1");
    expect(prompt.cancelOn).toBeNull();
  });
});
