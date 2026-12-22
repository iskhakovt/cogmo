/**
 * What an activity's throw leaves in the workflow and its history, on the dev
 * server (design/orchestration-temporal.md → Errors).
 */

import { randomUUID } from "node:crypto";
import { ApplicationFailure, ApplicationFailureCategory } from "@temporalio/common";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { resultActivity } from "./activity.js";
import { FLOW_CAPS } from "./flow/dispatcher.js";
import type { ThrowKind } from "./test/handlers.workflow.js";
import { type FlowHarness, startFlowHarness } from "./test/harness.js";

const MARKER = "personal-marker-7f3a";

let flow: FlowHarness;
const attempts: Record<ThrowKind, number> = { untyped: 0, typed: 0, delayed: 0 };

const typed = resultActivity(async () => err({ kind: "refused" as const, taskId: "task-1" }), {
  refused: "non_retryable",
});

beforeAll(async () => {
  flow = await startFlowHarness([], FLOW_CAPS, {
    activities: {
      throwing: async (kind: ThrowKind) => {
        attempts[kind]++;
        if (kind === "typed") return typed();
        if (kind === "delayed") {
          throw ApplicationFailure.create({
            type: "busy",
            message: `busy: ${MARKER}`,
            nonRetryable: false,
            details: [{ kind: "busy" }],
            nextRetryDelay: "50ms",
            category: ApplicationFailureCategory.BENIGN,
            cause: new Error(MARKER),
          });
        }
        throw new DrizzleQueryError(
          'insert into "inbound_messages" ("text") values ($1)',
          [`remind me about ${MARKER}`],
          new Error(`duplicate key value (text)=(${MARKER})`),
        );
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await flow?.close();
});

/** Every payload's bytes in a history, decoded: `historyToJSON` leaves them base64. */
function decodedPayloads(json: string): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "data" && typeof value === "string") {
        found.push(Buffer.from(value, "base64").toString("utf8"));
      } else {
        walk(value);
      }
    }
  };
  walk(JSON.parse(json));
  return found;
}

async function run(kind: ThrowKind) {
  const workflowId = `activity-failure:${kind}:${randomUUID()}`;
  const seen = await flow.temporal.client.workflow.execute("activityFailureWorkflow", {
    taskQueue: flow.taskQueue,
    workflowId,
    args: [kind],
  });
  const history = historyToJSON(
    await flow.temporal.client.workflow.getHandle(workflowId).fetchHistory(),
  );
  return { workflowId, seen, history, payloads: decodedPayloads(history) };
}

describe("an activity's failure in history", () => {
  it("holds the class name and a generic message of an untyped throw, retried, and logs its class with the ids", async () => {
    const logged = vi.spyOn(logger, "error");

    const { workflowId, seen, history, payloads } = await run("untyped");

    expect(JSON.stringify(seen)).not.toContain(MARKER);
    expect(history).not.toContain(MARKER);
    expect(payloads.join("\n")).not.toContain(MARKER);
    expect(seen).toContainEqual(
      expect.objectContaining({
        type: "DrizzleQueryError",
        message: "activity failed; the worker logged its error",
        nonRetryable: false,
        details: [],
      }),
    );
    expect(attempts.untyped).toBe(2);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({ name: "DrizzleQueryError" }),
        workflowId,
        activityType: "throwing",
      }),
      "activity failed",
    );
    expect(JSON.stringify(logged.mock.calls)).not.toContain(MARKER);
  });

  it("keeps a typed failure's kind and details intact, in the workflow and in history", async () => {
    const { seen, payloads } = await run("typed");

    expect(seen).toContainEqual(
      expect.objectContaining({
        type: "refused",
        message: "refused",
        nonRetryable: true,
        details: [{ kind: "refused", taskId: "task-1" }],
      }),
    );
    expect(payloads).toContain(JSON.stringify({ kind: "refused", taskId: "task-1" }));
    expect(attempts.typed).toBe(1);
  });

  it("keeps a typed failure's retry delay and category, without its message or cause", async () => {
    const warned = vi.spyOn(logger, "warn");

    const { workflowId, seen, history, payloads } = await run("delayed");

    expect(history).not.toContain(MARKER);
    expect(payloads.join("\n")).not.toContain(MARKER);
    expect(seen).toContainEqual(
      expect.objectContaining({
        type: "busy",
        message: "busy",
        nonRetryable: false,
        category: ApplicationFailureCategory.BENIGN,
        details: [{ kind: "busy" }],
      }),
    );
    expect(history).toMatch(/"nextRetryDelay":\s*"0\.050s"/);
    expect(history).toContain("APPLICATION_ERROR_CATEGORY_BENIGN");
    expect(attempts.delayed).toBe(2);
    expect(warned).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId, activityType: "throwing" }),
      "activity failed",
    );
  });
});
