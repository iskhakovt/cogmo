/**
 * Entity workflows on the dev server (design/orchestration-temporal.md →
 * Entity workflow): where a wake lands, whatever the key's workflow is doing.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import type { EntityActivities, EntityRow } from "../test/entity.workflow.js";
import { type FlowHarness, recordHistory, startFlowHarness, until, wait } from "../test/harness.js";
import { defineFunction } from "./define.js";
import { FLOW_CAPS } from "./dispatcher.js";
import type { FlowEvent } from "./types.js";

const functions = [
  defineFunction({
    id: "entity",
    trigger: "coding/task/start",
    workflowType: "testEntityWorkflow",
    entity: { key: (data) => data.taskId },
  }),
];

/** The rows the workflows read, by key, and what each read found. */
const rows = new Map<string, EntityRow>();
const reads = new Map<string, EntityRow[]>();

const activities: EntityActivities = {
  readEntityRow: async (key) => {
    const row = rows.get(key) ?? "open";
    reads.set(key, [...readsOf(key), row]);
    return row;
  },
};

function readsOf(key: string): EntityRow[] {
  return reads.get(key) ?? [];
}

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness(functions, FLOW_CAPS, { activities: { ...activities } });
});

afterAll(async () => {
  await flow?.close();
});

/** Write the row, then publish its wake under `id`, as an owed event would. */
async function wake(key: string, id: string, row: EntityRow): Promise<void> {
  rows.set(key, row);
  const event: FlowEvent = { name: "coding/task/start", id, data: { taskId: key } };
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
}

/** Resolves once the key's workflow has read its row `count` times. */
async function readTimes(key: string, count: number): Promise<void> {
  await until(() => readsOf(key).length >= count, 15_000);
}

function handleOf(key: string) {
  return flow.temporal.client.workflow.getHandle(`entity:${key}`);
}

/** The statuses of the key's runs, sorted, once it has `count` and none is open. */
async function runsOf(key: string, count: number): Promise<string[]> {
  let statuses: string[] = [];
  await until(async () => {
    statuses = [];
    const query = `WorkflowId = "entity:${key}"`;
    for await (const run of flow.temporal.client.workflow.list({ query })) {
      statuses.push(run.status.name);
    }
    return statuses.length === count && !statuses.includes("RUNNING");
  }, 15_000);
  return statuses.sort();
}

/** How many wakes the history of the key's run `runId`, or its latest, holds. */
async function wakesOf(key: string, runId: string | undefined): Promise<number> {
  const handle = flow.temporal.client.workflow.getHandle(`entity:${key}`, runId);
  const { events } = await handle.fetchHistory();
  return (events ?? []).filter((event) => event.workflowExecutionSignaledEventAttributes).length;
}

describe.concurrent("entity workflow", () => {
  it("is started by its first wake and reads again on each later one, a duplicate included", async () => {
    const key = randomUUID();
    await wake(key, "w1", "open");
    await readTimes(key, 1);
    await wake(key, "w1", "open");
    await readTimes(key, 2);
    await wake(key, "w2", "terminal");
    await handleOf(key).result();

    expect(readsOf(key)).toEqual(["open", "open", "terminal"]);
    expect(await runsOf(key, 1)).toEqual(["COMPLETED"]);
  });

  it("starts again for a wake that finds it completed or terminated", async () => {
    const key = randomUUID();
    await wake(key, "w1", "terminal");
    await handleOf(key).result();
    await wake(key, "w1", "open");
    await readTimes(key, 2);
    await handleOf(key).terminate();
    await wake(key, "w2", "terminal");
    await readTimes(key, 3);

    expect(readsOf(key)).toEqual(["terminal", "open", "terminal"]);
    expect(await runsOf(key, 3)).toEqual(["COMPLETED", "COMPLETED", "TERMINATED"]);
  });

  it("completes in the same run when a wake lands as it completes", async () => {
    const key = randomUUID();
    flow.holds.set(`entity:${key}`, async (command) => {
      if (command !== "complete") return;
      await wake(key, "w3", "terminal");
      await wait(300);
    });
    await wake(key, "w1", "open");
    await readTimes(key, 1);
    await wake(key, "w2", "terminal");
    await handleOf(key).result();

    expect(await wakesOf(key, undefined)).toBe(3);
    expect(readsOf(key)).toEqual(["open", "terminal"]);
    expect(await runsOf(key, 1)).toEqual(["COMPLETED"]);
    await recordHistory(flow, "entity-buffered-completion", `entity:${key}`, null);
  });

  it("reads in the next run what a wake announced as it continued as new", async () => {
    const key = randomUUID();
    flow.holds.set(`entity:${key}`, async (command) => {
      if (command !== "continue_as_new") return;
      await wake(key, "w2", "terminal");
      await wait(300);
    });
    await wake(key, "w1", "rolling");

    expect(await runsOf(key, 2)).toEqual(["COMPLETED", "CONTINUED_AS_NEW"]);
    // The first run holds both wakes: its continue-as-new was refused for the second.
    const { raw } = await handleOf(key).describe();
    const firstRunId = expectDefined(raw.workflowExecutionInfo?.firstRunId, "first run id");
    expect(await wakesOf(key, firstRunId)).toBe(2);
    expect(readsOf(key)).toEqual(["rolling", "terminal"]);
  });
});
