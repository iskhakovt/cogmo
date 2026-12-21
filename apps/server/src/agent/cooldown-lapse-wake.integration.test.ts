/**
 * `cooldown-lapse-wake` on the dev server: its checks, the wake it emits, its
 * one run per arming write, and its failure report. The check activity is a
 * fake scripted per write key; what the workflow publishes reaches the
 * harness's Inngest side.
 */

import { randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineFunction } from "../temporal/flow/define.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../temporal/test/harness.js";
import { expectDefined } from "../test/assertions.js";
import type { CooldownLapse } from "./conversation/check-cooldown-lapse.js";
import {
  COOLDOWN_LAPSE_CAPS,
  cooldownLapseArmedEventId,
  cooldownLapseWakeEventId,
} from "./cooldown.js";
import {
  type CooldownLapseWakeActivities,
  cooldownLapseWakeFunction,
} from "./cooldown-lapse-wake.js";
import { cooldownLapseStateQuery } from "./cooldown-lapse-wake.workflow.js";

let flow: FlowHarness;

/** What each write key's checks return, in order; the last repeats. A `throw` fails the attempt. */
const checks = new Map<string, Array<CooldownLapse | "throw">>();
const checkCalls: string[] = [];

const activities: CooldownLapseWakeActivities = {
  checkCooldownLapse: async ({ writeKey }) => {
    checkCalls.push(writeKey);
    const script = expectDefined(checks.get(writeKey), `${writeKey}'s checks`);
    const next = expectDefined(script.length > 1 ? script.shift() : script[0], "a check");
    if (next === "throw") throw new Error("connection terminated");
    return next;
  },
};

beforeAll(async () => {
  flow = await startFlowHarness(
    [
      cooldownLapseWakeFunction,
      defineFunction({
        id: "on-failure",
        trigger: "flow/function.failed",
        workflowType: "testHandlerWorkflow",
      }),
    ],
    FLOW_CAPS,
    { activities: { ...activities } },
  );
});

afterAll(async () => {
  await flow?.close();
});

/** A write key in the shape the turn workflow's Fail carries. */
function newWriteKey(): string {
  return `turn-failed:handle-message:${randomUUID()}`;
}

async function armLapse(
  conversationId: string,
  writeKey: string,
  cooldownSeconds: number,
  caps: { maxChecks: number; minRecheckMs: number },
) {
  const id = cooldownLapseArmedEventId(writeKey);
  const emitted = await flow.dispatcher.emit([
    {
      name: "conversation/cooldown/lapse-armed",
      id,
      data: { conversationId, writeKey, cooldownSeconds, ...caps },
    },
  ]);
  expect(emitted.isOk()).toBe(true);
  return flowWorkflowId(cooldownLapseWakeFunction.id, id);
}

async function statusOf(workflowId: string): Promise<string | null> {
  try {
    return (await flow.temporal.client.workflow.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

async function resultOf(workflowId: string): Promise<unknown> {
  await until(async () => (await statusOf(workflowId)) !== null, 15_000);
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

const sentIds = () => flow.inngestSent.map((event) => event.id);

describe("cooldown-lapse-wake", () => {
  it("rechecks a cooldown that still reads open, then wakes the conversation", async () => {
    const conversationId = randomUUID();
    const writeKey = newWriteKey();
    checks.set(writeKey, [{ kind: "wait", remainingMs: 200 }, { kind: "lapsed" }]);

    const wakeId = await armLapse(conversationId, writeKey, 1, COOLDOWN_LAPSE_CAPS);

    expect(await resultOf(wakeId)).toEqual({ kind: "woken", checks: 2 });
    expect(checkCalls.filter((call) => call === writeKey)).toHaveLength(2);
    expect(
      flow.inngestSent.find((event) => event.id === cooldownLapseWakeEventId(writeKey)),
    ).toMatchObject({
      name: "inbound/ready",
      data: { conversationId, triggerInboundId: null, origin: "cooldown_lapse" },
    });
    await recordHistory(flow, "cooldown-lapse-wake", wakeId, null);
  });

  it("ends with no emit when a newer epoch holds the conversation", async () => {
    const conversationId = randomUUID();
    const writeKey = newWriteKey();
    checks.set(writeKey, [{ kind: "superseded" }]);

    expect(
      await resultOf(await armLapse(conversationId, writeKey, 1, COOLDOWN_LAPSE_CAPS)),
    ).toEqual({
      kind: "superseded",
      checks: 1,
    });
    expect(sentIds()).not.toContain(cooldownLapseWakeEventId(writeKey));
  });

  it("runs once per arming write, and two of one conversation at once", async () => {
    const conversationId = randomUUID();
    const first = newWriteKey();
    const second = newWriteKey();
    checks.set(first, [{ kind: "lapsed" }]);
    checks.set(second, [{ kind: "lapsed" }]);

    const firstId = await armLapse(conversationId, first, 2, COOLDOWN_LAPSE_CAPS);
    const secondId = await armLapse(conversationId, second, 2, COOLDOWN_LAPSE_CAPS);
    expect(await armLapse(conversationId, first, 2, COOLDOWN_LAPSE_CAPS)).toBe(firstId);

    // Both sleep out their cooldown side by side, neither queued behind the other.
    await until(
      async () =>
        (await statusOf(firstId)) === "RUNNING" && (await statusOf(secondId)) === "RUNNING",
      15_000,
    );
    expect(
      await flow.temporal.client.workflow.getHandle(firstId).query(cooldownLapseStateQuery),
    ).toEqual({ phase: "sleeping", checks: 0 });
    await Promise.all([resultOf(firstId), resultOf(secondId)]);
    expect(checkCalls.filter((call) => call === first)).toHaveLength(1);
    expect(checkCalls.filter((call) => call === second)).toHaveLength(1);
    expect(
      flow.inngestSent.filter((event) => event.id === cooldownLapseWakeEventId(first)),
    ).toHaveLength(1);
    expect(sentIds()).toContain(cooldownLapseWakeEventId(second));
  });

  it("fails its last allowed wait as cooldown_lapse_unconfirmed, which the lane reports", {
    timeout: 60_000,
  }, async () => {
    const conversationId = randomUUID();
    const writeKey = newWriteKey();
    checks.set(writeKey, [{ kind: "wait", remainingMs: 10 }]);

    const wakeId = await armLapse(conversationId, writeKey, 1, { maxChecks: 3, minRecheckMs: 200 });

    await expect(resultOf(wakeId)).rejects.toThrow();
    expect(checkCalls.filter((call) => call === writeKey)).toHaveLength(3);
    await until(() => begun(flow.journal, `on-failure:failed:${wakeId}`).length === 1, 15_000);
    const [reported] = begun(flow.journal, `on-failure:failed:${wakeId}`);
    expect(expectDefined(reported, "report").data).toMatchObject({
      functionId: "cooldown-lapse-wake",
      jobId: wakeId,
      reason: "failed",
      failure: { type: "cooldown_lapse_unconfirmed" },
    });
    expect(sentIds()).not.toContain(cooldownLapseWakeEventId(writeKey));
    await recordHistory(flow, "cooldown-lapse-wake-unconfirmed", wakeId, null);
  });

  it("fails when a check runs out of attempts, which the lane reports", {
    timeout: 60_000,
  }, async () => {
    const conversationId = randomUUID();
    const writeKey = newWriteKey();
    checks.set(writeKey, ["throw"]);

    const wakeId = await armLapse(conversationId, writeKey, 1, COOLDOWN_LAPSE_CAPS);

    await expect(resultOf(wakeId)).rejects.toThrow();
    expect(checkCalls.filter((call) => call === writeKey)).toHaveLength(5);
    await until(() => begun(flow.journal, `on-failure:failed:${wakeId}`).length === 1, 15_000);
    const [reported] = begun(flow.journal, `on-failure:failed:${wakeId}`);
    expect(expectDefined(reported, "report").data).toMatchObject({
      functionId: "cooldown-lapse-wake",
      reason: "failed",
    });
  });
});
