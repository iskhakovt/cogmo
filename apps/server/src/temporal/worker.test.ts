import { Writable } from "node:stream";
import { trace } from "@opentelemetry/api";
import type { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { composeInterceptors } from "@temporalio/common/internal/internal-workflow";
import {
  type ActivityInterceptorsFactory,
  type NativeConnection,
  Worker,
} from "@temporalio/worker";
import pino from "pino";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { EventPublisher } from "../inngest/durable.js";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import { setupOtelHarness } from "../test/otel-harness.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import { createTemporalWorker } from "./worker.js";

describe("createTemporalWorker", () => {
  const activity = async (): Promise<void> => undefined;

  it.each([
    ["one of the flow layer's", [{ emit: activity, lookup: activity }], "emit"],
    ["another group's", [{ lookup: activity, sweep: activity }, { lookup: activity }], "lookup"],
  ])("refuses a domain activity named like %s", async (_label, activities, name) => {
    await expect(
      createTemporalWorker({
        connection: mock<NativeConnection>(),
        namespace: "n",
        taskQueue: "q",
        dispatcher: mock<Dispatcher>(),
        publisher: mock<EventPublisher>(),
        activities,
        workflowBundle: { code: "" },
        shutdownGraceTime: "1s",
        logger,
        sinks: {},
      }),
    ).rejects.toThrow(`activity names defined by two groups: ${name}`);
  });

  it("logs and traces each attempt outside the failure scrub, so neither holds the raw failure", async () => {
    const otel = setupOtelHarness({ activeContext: true });
    onTestFinished(() => otel.shutdown());
    const create = vi.spyOn(Worker, "create").mockResolvedValue(mock<Worker>());
    const chunks: string[] = [];
    const lineSpanIds: Array<string | undefined> = [];
    const captured = pino(
      { level: "info" },
      new Writable({
        write(chunk, _encoding, done) {
          chunks.push(String(chunk));
          lineSpanIds.push(trace.getActiveSpan()?.spanContext().spanId);
          done();
        },
      }),
    );
    await createTemporalWorker({
      connection: mock<NativeConnection>(),
      namespace: "n",
      taskQueue: "q",
      dispatcher: mock<Dispatcher>(),
      publisher: mock<EventPublisher>(),
      activities: [],
      workflowBundle: { code: "" },
      shutdownGraceTime: "1s",
      logger: captured,
      sinks: {},
    });
    const options = expectDefined(create.mock.calls[0], "Worker.create call")[0];
    const factories: ReadonlyArray<ActivityInterceptorsFactory> =
      options.interceptors?.activity ?? [];
    create.mockRestore();

    const ctx = mock<Context>({
      info: mock<Context["info"]>({
        activityId: "1",
        activityType: "probe",
        attempt: 1,
        workflowExecution: { workflowId: "w", runId: "r" },
        inWorkflow: true,
      }),
      cancellationSignal: new AbortController().signal,
    });
    // Chained as the worker chains an attempt's inbound interceptors.
    const execute = composeInterceptors(
      factories.map((factory) => factory(ctx).inbound ?? {}),
      "execute",
      () => Promise.reject(new TypeError("raw throw")),
    );
    const thrown = await execute({ args: [], headers: {} }).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    const end = expectDefined(
      chunks
        .map((chunk) => z.record(z.string(), z.unknown()).parse(JSON.parse(chunk)))
        .find((line) => line.msg === "activity attempt ended"),
      "end line",
    );
    // The scrub turns the raw throw into a retryable `ApplicationFailure`; inside it, the line would see the raw throw.
    expect(end).toMatchObject({
      activityType: "probe",
      settled: "failed",
      failureType: "other",
      retryable: true,
    });

    const spans = otel.getSpans();
    expect(spans).toHaveLength(1);
    const span = expectDefined(spans[0], "the attempt's span");
    expect(span).toMatchObject({
      name: "RunActivity:probe",
      attributes: { temporalActivityId: "1", temporalWorkflowId: "w", run_id: "r" },
      status: { message: "activity failed; the worker logged its error" },
    });
    expect(JSON.stringify([span.status, span.events, span.attributes])).not.toContain("raw throw");
    // Every line of the attempt, its start and end among them, is written inside its span.
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(new Set(lineSpanIds)).toEqual(new Set([span.spanContext().spanId]));
  });
});
