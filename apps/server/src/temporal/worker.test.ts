import { Writable } from "node:stream";
import type { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import {
  type ActivityExecuteInput,
  type ActivityInterceptorsFactory,
  type NativeConnection,
  Worker,
} from "@temporalio/worker";
import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { EventPublisher } from "../inngest/durable.js";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import { createTemporalWorker } from "./worker.js";

describe("createTemporalWorker", () => {
  it("refuses a domain activity named like one of the flow layer's", async () => {
    await expect(
      createTemporalWorker({
        connection: mock<NativeConnection>(),
        namespace: "n",
        taskQueue: "q",
        dispatcher: mock<Dispatcher>(),
        publisher: mock<EventPublisher>(),
        activities: { emit: async () => undefined, lookup: async () => undefined },
        workflowBundle: { code: "" },
        shutdownGraceTime: "1s",
        logger,
        sinks: {},
      }),
    ).rejects.toThrow("activity names taken by the flow layer: emit");
  });

  it("logs each attempt outside the failure scrub, so the end line reads the scrubbed failure", async () => {
    const create = vi.spyOn(Worker, "create").mockResolvedValue(mock<Worker>());
    const chunks: string[] = [];
    const captured = pino(
      { level: "info" },
      new Writable({
        write(chunk, _encoding, done) {
          chunks.push(String(chunk));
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
      activities: {},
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
      }),
      cancellationSignal: new AbortController().signal,
    });
    // The SDK's order: the first factory is the outermost interceptor.
    const executes = factories.map((factory) =>
      expectDefined(factory(ctx).inbound?.execute, "execute"),
    );
    const run = (index: number, input: ActivityExecuteInput): Promise<unknown> => {
      const execute = executes[index];
      if (execute === undefined) return Promise.reject(new TypeError("raw throw"));
      return execute(input, (next) => run(index + 1, next));
    };
    const thrown = await run(0, { args: [], headers: {} }).catch((error: unknown) => error);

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
  });
});
