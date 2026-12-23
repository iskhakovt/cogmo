/**
 * Handler workflows the flow tests register functions against. Each reports
 * to the test through activities, and takes its behaviour from the plan the
 * test set for its event.
 */

import { ApplicationFailure, proxyActivities, sleep, workflowInfo } from "@temporalio/workflow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { z } from "zod";
import { cronTriggerId } from "../flow/cron.workflow.js";
import type { CronArgs, FlowEvent } from "../flow/types.js";

export interface HandlerPlan {
  sleepMs: number;
  /** An `ApplicationFailure` type to fail with, after the sleep. */
  fail: string | null;
}

export interface TestActivities {
  begin(input: { workflowId: string; eventId: string; data: unknown }): Promise<HandlerPlan>;
  end(input: { workflowId: string }): Promise<void>;
}

const { begin, end } = proxyActivities<TestActivities>({
  startToCloseTimeout: "10s",
  retry: { maximumAttempts: 3 },
});

export async function testHandlerWorkflow(event: FlowEvent): Promise<void> {
  const { workflowId } = workflowInfo();
  const plan = await begin({ workflowId, eventId: event.id, data: event.data });
  if (plan.sleepMs > 0) await sleep(plan.sleepMs);
  if (plan.fail !== null) {
    throw ApplicationFailure.nonRetryable("planned failure", plan.fail, { kind: plan.fail });
  }
  await end({ workflowId });
}

export async function testCronWorkflow(args: CronArgs): Promise<void> {
  const { workflowId } = workflowInfo();
  await begin({ workflowId, eventId: cronTriggerId(args.functionId), data: args });
}

const ShapeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("circle"), radius: z.number() }),
  z.object({ kind: z.literal("square"), side: z.number() }),
]);

/** Zod, Remeda and ts-pattern's `.exhaustive()` inside the sandbox. */
export async function sandboxStackWorkflow(shapes: unknown[]): Promise<number[]> {
  return R.pipe(
    shapes,
    R.map((shape) => ShapeSchema.parse(shape)),
    R.map((shape) =>
      match(shape)
        .with({ kind: "circle" }, ({ radius }) => Math.round(Math.PI * radius ** 2))
        .with({ kind: "square" }, ({ side }) => side ** 2)
        .exhaustive(),
    ),
    R.sortBy(R.identity()),
  );
}

/** An untyped throw, a `resultActivity` failure, or a typed failure with a retry delay and a category. */
export type ThrowKind = "untyped" | "typed" | "delayed";

export interface ThrowingActivities {
  /** Throws what the test planned for the call. */
  throwing(kind: ThrowKind): Promise<void>;
}

const { throwing } = proxyActivities<ThrowingActivities>({
  startToCloseTimeout: "10s",
  retry: { initialInterval: "10ms", maximumAttempts: 2 },
});

/** One activity failure as the workflow sees it: every message, type and stack on its chain. */
export async function activityFailureWorkflow(kind: ThrowKind): Promise<unknown[]> {
  try {
    await throwing(kind);
    return [];
  } catch (error) {
    const chain: unknown[] = [];
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      chain.push({
        name: cause.name,
        message: cause.message,
        stack: cause.stack ?? "",
        ...(cause instanceof ApplicationFailure && {
          type: cause.type,
          nonRetryable: cause.nonRetryable,
          category: cause.category,
          details: cause.details,
        }),
      });
    }
    return chain;
  }
}
