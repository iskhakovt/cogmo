import type { NativeConnection } from "@temporalio/worker";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { EventPublisher } from "../inngest/durable.js";
import { logger } from "../logger.js";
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
});
