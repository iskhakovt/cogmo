/**
 * What an activity's throw leaves in the workflow and its history, on the dev
 * server (design/orchestration-temporal.md → Errors).
 */

import { randomUUID } from "node:crypto";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { err } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resultActivity } from "./activity.js";
import { FLOW_CAPS } from "./flow/dispatcher.js";
import { type FlowHarness, startFlowHarness } from "./test/harness.js";

const MARKER = "personal-marker-7f3a";

let flow: FlowHarness;
const attempts = { untyped: 0, typed: 0 };

const typed = resultActivity(async () => err({ kind: "refused" as const }), {
  refused: "non_retryable",
});

beforeAll(async () => {
  flow = await startFlowHarness([], FLOW_CAPS, {
    activities: {
      throwing: async (kind: "untyped" | "typed") => {
        attempts[kind]++;
        if (kind === "typed") return typed();
        throw new DrizzleQueryError(
          'insert into "inbound_messages" ("text") values ($1)',
          [`remind me about ${MARKER}`],
          new Error(`duplicate key value (text)=(${MARKER})`),
        );
      },
    },
  });
});

afterAll(async () => {
  await flow?.close();
});

async function run(kind: "untyped" | "typed"): Promise<{ seen: string; history: string }> {
  const workflowId = `activity-failure:${kind}:${randomUUID()}`;
  const seen = await flow.temporal.client.workflow.execute("activityFailureWorkflow", {
    taskQueue: flow.taskQueue,
    workflowId,
    args: [kind],
  });
  const history = await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory();
  return { seen: JSON.stringify(seen), history: historyToJSON(history) };
}

describe("an activity's failure in history", () => {
  it("holds the class name and a generic message of an untyped throw, retried as before", async () => {
    const { seen, history } = await run("untyped");

    expect(seen).not.toContain(MARKER);
    expect(history).not.toContain(MARKER);
    expect(seen).toContain('"type":"DrizzleQueryError"');
    expect(seen).toContain('"nonRetryable":false');
    expect(attempts.untyped).toBe(2);
  });

  it("keeps a typed failure's kind and details", async () => {
    const { seen } = await run("typed");

    expect(JSON.parse(seen)).toContainEqual(
      expect.objectContaining({
        type: "refused",
        message: "refused",
        nonRetryable: true,
        details: [{ kind: "refused" }],
      }),
    );
    expect(attempts.typed).toBe(1);
  });
});
