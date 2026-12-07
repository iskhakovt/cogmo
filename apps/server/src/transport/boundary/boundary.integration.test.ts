/**
 * The boundary hold's functions on the dev server: the waiter's timeout and
 * its cancel, the janitor's scan, and the prompt edit each resolution starts.
 * The activities are fakes that record their calls; the resolve emits what
 * `resolveBoundary` emits once its transaction commits.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BoundaryResolvedData,
  buildBoundaryPendingEvent,
  buildBoundaryResolvedEvent,
} from "../../inngest/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
  wait,
} from "../../temporal/test/harness.js";
import type { BoundaryActivities, HoldRef } from "./activities.js";
import { boundaryFunctions } from "./functions.js";

let flow: FlowHarness;
const resolves: HoldRef[] = [];
const edits: BoundaryResolvedData[] = [];
/** Holds a tap resolved first, which the resolve finds gone. */
const gone = new Set<string>();
/** Holds whose sender the channel no longer admits. */
const rejected = new Set<string>();
let expired: HoldRef[] = [];

function resolvedData(hold: HoldRef, reason: BoundaryResolvedData["reason"]): BoundaryResolvedData {
  return {
    boundaryId: hold.boundaryId,
    channelId: hold.channelId,
    platformAddress: "42",
    promptMessageId: "9001",
    resolvedConversationId: `conv-${hold.boundaryId}`,
    reason,
    drainedInboundCount: 1,
  };
}

const activities: BoundaryActivities = {
  resolveBoundaryAsFresh: async (hold) => {
    resolves.push(hold);
    if (gone.has(hold.boundaryId)) return { ok: false, error: { kind: "boundary_not_found" } };
    if (rejected.has(hold.boundaryId)) return { ok: false, error: { kind: "identity_rejected" } };
    const emitted = await flow.dispatcher.emit([
      buildBoundaryResolvedEvent(resolvedData(hold, "waiter_timeout")),
    ]);
    if (emitted.isErr()) throw new Error(JSON.stringify(emitted.error));
    // Outlast the cancel the emit sent, so the waiter sees it while this runs.
    await wait(500);
    return {
      ok: true,
      value: { conversationId: `conv-${hold.boundaryId}`, drainedInboundCount: 1 },
    };
  },
  listExpiredBoundaries: async () => expired,
  editBoundaryPrompt: async (event) => {
    edits.push(event);
    return { kind: "performed", action: "edit_boundary_prompt", outcome: "edited" };
  },
};

beforeAll(async () => {
  flow = await startFlowHarness(boundaryFunctions(), FLOW_CAPS, { activities: { ...activities } });
});

afterAll(async () => {
  await flow?.close();
});

function hold(): HoldRef {
  return { boundaryId: randomUUID(), channelId: "tg-ch" };
}

async function pend(ref: HoldRef, timeoutMs: number): Promise<void> {
  const emitted = await flow.dispatcher.emit([
    buildBoundaryPendingEvent({ ...ref, platformAddress: "42", timeoutMs }),
  ]);
  expect(emitted.isOk()).toBe(true);
}

const statusOf = async (workflowId: string) =>
  (await flow.temporal.client.workflow.getHandle(workflowId).describe()).status.name;

describe("boundary-waiter", () => {
  it("resolves the hold as fresh at its timeout, and completes though its own resolution cancels it", async () => {
    const ref = hold();
    await pend(ref, 200);
    const waiterId = `boundary-waiter:${ref.boundaryId}`;

    const result = await flow.temporal.client.workflow.getHandle(waiterId).result();

    expect(result).toEqual({
      resolved: true,
      conversationId: `conv-${ref.boundaryId}`,
      drainedInboundCount: 1,
    });
    expect(await statusOf(waiterId)).toBe("COMPLETED");
    expect(resolves.filter((r) => r.boundaryId === ref.boundaryId)).toEqual([ref]);
    // The resolution starts the prompt edit on the hold's channel.
    const editId = `boundary-prompt-edit:boundary-resolved-${ref.boundaryId}`;
    expect(await flow.temporal.client.workflow.getHandle(editId).result()).toEqual({
      kind: "performed",
      action: "edit_boundary_prompt",
      outcome: "edited",
    });
    expect(edits.filter((e) => e.boundaryId === ref.boundaryId)).toEqual([
      resolvedData(ref, "waiter_timeout"),
    ]);
    await recordHistory(flow, "boundary-waiter-timeout", waiterId, null);
    await recordHistory(flow, "boundary-prompt-edit", editId, null);
  });

  it("ends already_resolved when its resolve finds the hold gone", async () => {
    const ref = hold();
    gone.add(ref.boundaryId);
    await pend(ref, 50);

    const result = await flow.temporal.client.workflow
      .getHandle(`boundary-waiter:${ref.boundaryId}`)
      .result();

    expect(result).toEqual({ resolved: false, reason: "already_resolved" });
  });

  it("returns a failed resolve as its verdict", async () => {
    const ref = hold();
    rejected.add(ref.boundaryId);
    await pend(ref, 50);

    const result = await flow.temporal.client.workflow
      .getHandle(`boundary-waiter:${ref.boundaryId}`)
      .result();

    expect(result).toEqual({ resolved: false, reason: "identity_rejected" });
  });

  it("is cancelled by a resolution before its timeout, and resolves nothing", async () => {
    const ref = hold();
    await pend(ref, 30_000);
    const waiterId = `boundary-waiter:${ref.boundaryId}`;
    await until(async () => (await statusOf(waiterId)) === "RUNNING", 10_000);

    const tapped = await flow.dispatcher.emit([
      buildBoundaryResolvedEvent(resolvedData(ref, "user_resume")),
    ]);
    expect(tapped.isOk()).toBe(true);

    await until(async () => (await statusOf(waiterId)) === "CANCELLED", 10_000);
    expect(resolves.filter((r) => r.boundaryId === ref.boundaryId)).toEqual([]);
    await until(() => edits.some((e) => e.boundaryId === ref.boundaryId), 10_000);
    await recordHistory(flow, "boundary-waiter-cancel", waiterId, null);
  });
});

describe("boundary-janitor", () => {
  it("resolves every expired hold and counts those it resolved", async () => {
    const open = hold();
    const tappedMeanwhile = hold();
    const unadmitted = hold();
    gone.add(tappedMeanwhile.boundaryId);
    rejected.add(unadmitted.boundaryId);
    expired = [open, tappedMeanwhile, unadmitted];
    const workflowId = `boundary-janitor-test:${randomUUID()}`;

    const handle = await flow.temporal.client.workflow.start("boundaryJanitorWorkflow", {
      workflowId,
      taskQueue: flow.taskQueue,
      args: [{ functionId: "boundary-janitor", schedule: "* * * * *" }],
    });

    expect(await handle.result()).toEqual({ resolved: 1, scanned: 3 });
    expect(resolves.filter((r) => expired.some((e) => e.boundaryId === r.boundaryId))).toEqual(
      expired,
    );
    await recordHistory(flow, "boundary-janitor", workflowId, null);
  });
});
