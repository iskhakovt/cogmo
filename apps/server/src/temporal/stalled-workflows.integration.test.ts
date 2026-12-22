/**
 * The `workflows:stalled` entry against the dev server
 * (design/liveness.md → Stalled workflows): a workflow whose tasks really fail
 * turns it `wedged`, and one that completes a task again turns it back. The
 * file has a namespace of its own, since the read counts a whole namespace.
 */

import { randomUUID } from "node:crypto";
import { msToTs } from "@temporalio/common/lib/time";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CheckReading, LivenessCheck } from "../liveness/check.js";
import {
  STALLED_WORKFLOWS_CHECK_BOUNDS,
  stalledWorkflowsCheck,
} from "../liveness/stalled-workflows-check.js";
import { logger } from "../logger.js";
import { fileTemporal } from "../test/worker-temporal.js";
import { connectTemporal } from "./client.js";
import { FLOW_CAPS } from "./flow/dispatcher.js";
import { readStalledWorkflows } from "./stalled-workflows.js";
import { type FlowHarness, startFlowHarness, until, wait } from "./test/harness.js";

const namespace = `stalled-${randomUUID()}`;
let flow: FlowHarness;

/** Register the file's namespace and wait until the server answers for it. */
async function createNamespace(): Promise<void> {
  const temporal = await connectTemporal({
    address: fileTemporal().address,
    namespace,
    tls: null,
    logger,
  });
  try {
    await temporal.connection.workflowService.registerNamespace({
      namespace,
      workflowExecutionRetentionPeriod: msToTs("1 day"),
    });
    await until(
      () =>
        temporal.client.workflow.count().then(
          () => true,
          () => false,
        ),
      30_000,
    );
  } finally {
    await temporal.close();
  }
}

beforeAll(async () => {
  await createNamespace();
  flow = await startFlowHarness([], FLOW_CAPS, { namespace });
});

afterAll(async () => {
  await flow?.close();
});

function startCheck(): LivenessCheck {
  return stalledWorkflowsCheck({
    read: () => readStalledWorkflows(flow.temporal, STALLED_WORKFLOWS_CHECK_BOUNDS.readDeadlineMs),
    wall: () => new Date(),
    bounds: STALLED_WORKFLOWS_CHECK_BOUNDS,
  });
}

/** Evaluate until the check reports `status`. */
async function readingOf(
  check: LivenessCheck,
  status: CheckReading["status"],
  timeoutMs: number,
): Promise<CheckReading> {
  let reading = check.evaluate(0);
  await until(async () => {
    if (reading.status === status) return true;
    await wait(200);
    reading = check.evaluate(0);
    return reading.status === status;
  }, timeoutMs);
  return reading;
}

describe("stalled workflows", () => {
  it("warns wedged while a workflow's tasks keep failing, and passes once one completes", async () => {
    const workflowId = `stalled-${randomUUID()}`;
    const handle = await flow.temporal.client.workflow.start("stalledTestWorkflow", {
      workflowId,
      taskQueue: flow.taskQueue,
      // The worker reports a task's first failure and lets its retries time out.
      workflowTaskTimeout: "1s",
    });
    const check = startCheck();

    expect(await readingOf(check, "warn", 60_000)).toEqual({
      status: "warn",
      reason: "wedged",
      output: "wedged: a workflow's tasks keep failing",
      observedValue: null,
      detail: `count=1 stalledTestWorkflow=${workflowId}`,
    });

    await handle.signal("fix");
    await handle.result();
    expect(await readingOf(check, "pass", 30_000)).toEqual({ status: "pass", observedValue: null });
  }, 150_000);

  it("doesn't count a workflow terminated while it was failing", async () => {
    const handle = await flow.temporal.client.workflow.start("stalledTestWorkflow", {
      workflowId: `stalled-${randomUUID()}`,
      taskQueue: flow.taskQueue,
      workflowTaskTimeout: "1s",
    });
    const check = startCheck();
    await readingOf(check, "warn", 60_000);

    await handle.terminate();
    expect(await readingOf(check, "pass", 30_000)).toEqual({ status: "pass", observedValue: null });
  }, 120_000);
});
