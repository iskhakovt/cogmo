import { createHash } from "node:crypto";
import {
  WorkflowExecutionAlreadyStartedError,
  type WorkflowHandle,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../../test/assertions.js";
import { createRegistry, defineFunction } from "./define.js";
import {
  createDispatcher,
  FLOW_CAPS,
  type FlowWorkflowClient,
  flowWorkflowId,
} from "./dispatcher.js";
import type { FlowEvent } from "./types.js";

const functions = [
  defineFunction({
    id: "turn",
    trigger: "inbound/ready",
    workflowType: "turnWorkflow",
    concurrency: { scope: "conversation-turn", key: (data) => data.conversationId, limit: 1 },
  }),
  defineFunction({ id: "plain", trigger: "coding/task/start", workflowType: "plainWorkflow" }),
  defineFunction({
    id: "once",
    trigger: "coding/task/pr-opened",
    workflowType: "onceWorkflow",
    idempotency: (event) => event.data.taskId,
  }),
  defineFunction({
    id: "idle",
    trigger: "response/ready",
    workflowType: "idleWorkflow",
    debounce: {
      key: (data) => data.conversationId,
      order: (data) => data.messageId,
      periodMs: 100,
      timeoutMs: null,
    },
    cancelOn: {
      event: "inbound/arrived",
      key: (data) => data.conversationId,
      order: (data) => data.inboundMessageId,
    },
  }),
  defineFunction({
    id: "burst",
    trigger: "coding/task/plan-approved",
    workflowType: "burstWorkflow",
    debounce: { key: (data) => data.taskId, periodMs: 100, timeoutMs: null },
  }),
  defineFunction({
    id: "waiter",
    trigger: "conversation/boundary/pending",
    workflowType: "waiterWorkflow",
    idempotency: (event) => event.data.boundaryId,
    cancelOn: { event: "conversation/boundary/resolved", key: (data) => data.boundaryId },
  }),
  defineFunction({
    id: "entity",
    trigger: "pipeline/gate.settled",
    workflowType: "entityWorkflow",
    entity: { key: (data) => data.gateKey },
  }),
  defineFunction({
    id: "narrowed",
    trigger: "coding/task/failed",
    workflowType: "narrowedWorkflow",
    where: (data) => data.reason === "run_terminated",
  }),
  defineFunction({
    id: "refresh",
    trigger: "model-catalog/refresh.requested",
    workflowType: "refreshWorkflow",
    concurrency: { limit: 1 },
    idempotency: () => "requested",
    cron: { schedule: "0 * * * *", paused: false },
  }),
  defineFunction({
    id: "beat",
    trigger: "model-catalog/refresh.requested",
    workflowType: "beatWorkflow",
    concurrency: { limit: 1 },
    idempotency: (event) => event.id,
    cron: { schedule: "0 * * * *", paused: false },
  }),
];

const client = mock<FlowWorkflowClient>();
const handle = mock<WorkflowHandle>();
const dispatcher = createDispatcher({
  client,
  taskQueue: "q",
  registry: createRegistry(functions),
  caps: FLOW_CAPS,
});

beforeEach(() => {
  client.getHandle.mockReset();
  client.getHandle.mockReturnValue(handle);
  client.start.mockReset();
  client.signalWithStart.mockReset();
  handle.cancel.mockReset();
  handle.signal.mockReset();
});

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

const ready = (conversationId: string): FlowEvent => ({
  name: "inbound/ready",
  id: `ready:${conversationId}`,
  data: { conversationId, triggerInboundId: null },
});

describe("flowWorkflowId", () => {
  it("keeps an id of 200 characters", () => {
    const rest = "x".repeat(200 - "fn:".length);
    expect(flowWorkflowId("fn", rest)).toBe(`fn:${rest}`);
  });

  it("replaces the rest of a longer id with its marked sha256", () => {
    const rest = "x".repeat(201 - "fn:".length);
    expect(flowWorkflowId("fn", rest)).toBe(`fn:#${sha(rest)}`);
  });

  it("keeps a hashed id apart from a literal equal to its digest", () => {
    const rest = "x".repeat(250);
    expect(flowWorkflowId("fn", rest)).not.toBe(flowWorkflowId("fn", sha(rest)));
    expect(flowWorkflowId("fn", rest)).not.toBe(flowWorkflowId("fn", `#${sha(rest)}`));
  });
});

describe("emit", () => {
  it("enqueues a laned run on its scope's lane, as a job named by the event id", async () => {
    expect((await dispatcher.emit([ready("c1")])).isOk()).toBe(true);
    expect(client.signalWithStart).toHaveBeenCalledWith("laneWorkflow", {
      workflowId: "lane:conversation-turn:c1",
      taskQueue: "q",
      args: [{ laneId: "lane:conversation-turn:c1", limit: 1, caps: FLOW_CAPS.lane, carried: [] }],
      signal: expect.objectContaining({ name: "enqueue" }),
      signalArgs: [
        {
          functionId: "turn",
          workflowType: "turnWorkflow",
          jobId: "turn:ready:c1",
          event: ready("c1"),
        },
      ],
    });
  });

  it("hashes a lane key and a job id that would pass 200 characters", async () => {
    const long = "c".repeat(250);
    await dispatcher.emit([ready(long)]);
    const options = expectDefined(client.signalWithStart.mock.calls[0], "call")[1];
    expect(options.workflowId).toBe(`lane:conversation-turn:#${sha(long)}`);
    expect(options.signalArgs).toEqual([
      expect.objectContaining({ jobId: `turn:#${sha(`ready:${long}`)}` }),
    ]);
  });

  it("starts an unlaned run with REJECT_DUPLICATE, and takes an already-started run as done", async () => {
    client.start.mockRejectedValue(
      new WorkflowExecutionAlreadyStartedError("started", "plain:e1", "plainWorkflow"),
    );
    const result = await dispatcher.emit([
      { name: "coding/task/start", id: "e1", data: { taskId: "t" } },
    ]);
    expect(result.isOk()).toBe(true);
    expect(client.start).toHaveBeenCalledWith("plainWorkflow", {
      workflowId: "plain:e1",
      taskQueue: "q",
      args: [{ name: "coding/task/start", id: "e1", data: { taskId: "t" } }],
      workflowIdReusePolicy: "REJECT_DUPLICATE",
    });
  });

  it("starts a run only for an event its where accepts, before anything reaches the server", async () => {
    await dispatcher.emit([
      { name: "coding/task/failed", id: "f1", data: { taskId: "t", reason: "verify_failed" } },
    ]);
    expect(client.start).not.toHaveBeenCalled();

    await dispatcher.emit([
      { name: "coding/task/failed", id: "f2", data: { taskId: "t", reason: "run_terminated" } },
    ]);
    expect(client.start).toHaveBeenCalledWith(
      "narrowedWorkflow",
      expect.objectContaining({ workflowId: "narrowed:f2" }),
    );
  });

  it("names an idempotent run by its key, not the event id", async () => {
    await dispatcher.emit([
      { name: "coding/task/pr-opened", id: "e2", data: { taskId: "t9", prNumber: 1 } },
    ]);
    expect(client.start).toHaveBeenCalledWith(
      "onceWorkflow",
      expect.objectContaining({ workflowId: "once:t9" }),
    );
  });

  it("wakes an entity's one workflow, handing it the key and none of the event", async () => {
    const long = "k".repeat(250);
    for (const gateKey of ["g1", long]) {
      await dispatcher.emit([
        { name: "pipeline/gate.settled", id: `s:${gateKey}`, data: { gateKey, waiter: 0 } },
      ]);
    }
    const wake = (workflowId: string, key: string) => [
      "entityWorkflow",
      {
        workflowId,
        taskQueue: "q",
        args: [key],
        signal: expect.objectContaining({ name: "wake" }),
        workflowIdReusePolicy: "ALLOW_DUPLICATE",
      },
    ];
    expect(client.signalWithStart.mock.calls).toEqual([
      wake("entity:g1", "g1"),
      wake(`entity:#${sha(long)}`, long),
    ]);
    expect(client.start).not.toHaveBeenCalled();
  });

  it("arrives at a debounced function's window with the event's order", async () => {
    await dispatcher.emit([
      { name: "response/ready", id: "r1", data: { conversationId: "c", messageId: "m7" } },
    ]);
    expect(client.signalWithStart).toHaveBeenCalledWith(
      "debounceWindowWorkflow",
      expect.objectContaining({
        workflowId: "debounce:idle:c",
        args: [
          {
            functionId: "idle",
            periodMs: 100,
            timeoutMs: null,
            caps: FLOW_CAPS.window,
            carried: null,
          },
        ],
        signalArgs: [{ event: expect.objectContaining({ id: "r1" }), order: "m7" }],
      }),
    );
  });

  it("arrives at an orderless window marked orderless, with the event's id in the order's place", async () => {
    await dispatcher.emit([
      { name: "coding/task/plan-approved", id: "p1", data: { taskId: "t", approvedAt: "z" } },
    ]);
    expect(client.signalWithStart).toHaveBeenCalledWith(
      "debounceWindowWorkflow",
      expect.objectContaining({
        workflowId: "debounce:burst:t",
        args: [
          {
            functionId: "burst",
            periodMs: 100,
            timeoutMs: null,
            caps: FLOW_CAPS.window,
            carried: null,
            orderless: true,
          },
        ],
        signalArgs: [{ event: expect.objectContaining({ id: "p1" }), order: "p1" }],
      }),
    );
  });

  it("signals a timer's window to cancel before it triggers anything, and takes a missing window as done", async () => {
    handle.signal.mockRejectedValue(
      new WorkflowNotFoundError("gone", "debounce:idle:c", undefined),
    );
    const result = await dispatcher.emit([
      { name: "inbound/arrived", id: "a1", data: { conversationId: "c", inboundMessageId: "m8" } },
    ]);
    expect(result.isOk()).toBe(true);
    expect(client.getHandle).toHaveBeenCalledWith("debounce:idle:c");
    expect(handle.signal).toHaveBeenCalledWith(expect.objectContaining({ name: "cancel" }), {
      order: "m8",
    });
  });

  it("cancels a waiter's run by its key", async () => {
    await dispatcher.emit([
      {
        name: "conversation/boundary/resolved",
        id: "x",
        data: {
          boundaryId: "b1",
          channelId: "c",
          channelSessionId: "s",
          promptMessageId: "m",
          resolvedConversationId: "v",
          reason: "user_fresh",
          drainedInboundCount: 0,
        },
      },
    ]);
    expect(client.getHandle).toHaveBeenCalledWith("waiter:b1");
    expect(handle.cancel).toHaveBeenCalledOnce();
  });

  it("forwards only the data the event's schema declares, on a lane, in a window and to a run", async () => {
    const extra = { note: "Lives in Berlin" };
    const laned: FlowEvent = { name: "model-catalog/refresh.requested", id: "l9", data: {} };
    const plain: FlowEvent = { name: "coding/task/start", id: "e9", data: { taskId: "t" } };
    const debounced: FlowEvent = {
      name: "response/ready",
      id: "r9",
      data: { conversationId: "c", messageId: "m9" },
    };
    const undeclared = [laned, plain, debounced].map((event) => ({
      ...event,
      ...extra,
      data: { ...event.data, ...extra },
    })) as unknown as FlowEvent[];

    expect((await dispatcher.emit(undeclared)).isOk()).toBe(true);
    expect((await dispatcher.startRun("plain", expectDefined(undeclared[1], "event"))).isOk()).toBe(
      true,
    );

    const signalled = (workflowId: string) =>
      client.signalWithStart.mock.calls.find(
        ([, options]) => options.workflowId === workflowId,
      )?.[1].signalArgs;
    expect(signalled("lane:refresh")).toEqual([expect.objectContaining({ event: laned })]);
    expect(signalled("debounce:idle:c")).toEqual([{ event: debounced, order: "m9" }]);
    expect(client.start.mock.calls.map(([, options]) => options.args)).toEqual([[plain], [plain]]);
  });

  it("forwards only the declared data of the event a failure report embeds", async () => {
    const job: FlowEvent = { name: "coding/task/start", id: "e9", data: { taskId: "t" } };
    const report = (event: unknown) =>
      ({
        name: "flow/function.failed",
        id: "f9",
        data: { functionId: "plain", jobId: "j", event, reason: "failed", failure: null },
      }) as unknown as FlowEvent;
    const undeclared = { ...job, data: { ...job.data, note: "Lives in Berlin" } };

    expect((await dispatcher.startRun("plain", report(undeclared))).isOk()).toBe(true);

    expect(expectDefined(client.start.mock.calls[0], "start")[1].args).toEqual([report(job)]);
    expect((await dispatcher.check([report({ ...job, data: {} })]))._unsafeUnwrapErr()).toEqual(
      expect.objectContaining({ kind: "invalid_event", event: "flow/function.failed" }),
    );
  });

  it("lets a transient client failure through for the caller's retry", async () => {
    client.signalWithStart.mockRejectedValue(new Error("unavailable"));
    await expect(dispatcher.emit([ready("c2")])).rejects.toThrow("unavailable");
  });

  it("refuses an event without an id, or with data its schema rejects, before dispatching any", async () => {
    const missing = await dispatcher.emit([ready("c3"), { ...ready("c4"), id: "" }]);
    expect(missing._unsafeUnwrapErr()).toEqual({ kind: "missing_id", event: "inbound/ready" });
    const invalid = await dispatcher.emit([
      {
        name: "inbound/ready",
        id: "e",
        data: { conversationId: 5, triggerInboundId: null } as never,
      },
    ]);
    expect(invalid._unsafeUnwrapErr()).toMatchObject({
      kind: "invalid_event",
      event: "inbound/ready",
    });
    expect(client.signalWithStart).not.toHaveBeenCalled();
  });
});

describe("cron tick jobs", () => {
  it("can't share a job id with a trigger whose idempotency key spells the tick's id", async () => {
    const time = "2026-12-05T00:00:00.000Z";
    const tick: FlowEvent = {
      name: "flow/cron.tick",
      id: `cron:beat:${time}`,
      data: { functionId: "beat", scheduledTime: time },
    };
    await dispatcher.startRun("beat", tick);
    await dispatcher.emit([{ name: "model-catalog/refresh.requested", id: tick.id, data: {} }]);
    const jobIds = client.signalWithStart.mock.calls
      .filter(([, options]) => options.workflowId === "lane:beat")
      .map(([, options]) => expectDefined(options.signalArgs, "job")[0]?.jobId);
    expect(jobIds).toEqual([`beat:#cron:${time}`, `beat:cron:beat:${time}`]);
  });
});

describe("check", () => {
  it("names the first event without an id or with data its schema rejects, dispatching nothing", async () => {
    expect((await dispatcher.check([ready("c")])).isOk()).toBe(true);
    const { id: _id, ...unkeyed } = ready("c");
    expect((await dispatcher.check([ready("c"), unkeyed]))._unsafeUnwrapErr()).toEqual({
      kind: "missing_id",
      event: "inbound/ready",
    });
    const invalid = { name: "inbound/ready", id: "e", data: { conversationId: 5 } };
    expect((await dispatcher.check([invalid]))._unsafeUnwrapErr()).toMatchObject({
      kind: "invalid_event",
    });
    expect(client.signalWithStart).not.toHaveBeenCalled();
  });
});

describe("startRun", () => {
  it("names a cron tick's job by the tick, and a trigger's by its idempotency key, on one lane", async () => {
    const tick: FlowEvent = {
      name: "flow/cron.tick",
      id: "cron:refresh:2026-12-05T00:00:00.000Z",
      data: { functionId: "refresh", scheduledTime: "2026-12-05T00:00:00.000Z" },
    };
    expect((await dispatcher.startRun("refresh", tick)).isOk()).toBe(true);
    await dispatcher.emit([{ name: "model-catalog/refresh.requested", id: "r", data: {} }]);
    const jobs = client.signalWithStart.mock.calls
      .filter(([, options]) => options.workflowId === "lane:refresh")
      .map(([, options]) => [options.workflowId, expectDefined(options.signalArgs, "job")[0]]);
    expect(jobs).toEqual([
      [
        "lane:refresh",
        expect.objectContaining({ jobId: "refresh:#cron:2026-12-05T00:00:00.000Z" }),
      ],
      ["lane:refresh", expect.objectContaining({ jobId: "refresh:requested" })],
    ]);
  });

  it("refuses an unknown function", async () => {
    const result = await dispatcher.startRun("nope", ready("c"));
    expect(result._unsafeUnwrapErr()).toEqual({ kind: "unknown_function", functionId: "nope" });
  });

  it("names a run by the run key an orderless window hands it, in place of the event id", async () => {
    const approved: FlowEvent = {
      name: "coding/task/plan-approved",
      id: "p2",
      data: { taskId: "t", approvedAt: "z" },
    };
    expect((await dispatcher.startRun("burst", approved, "chain-1:3")).isOk()).toBe(true);
    expect(client.start).toHaveBeenCalledWith(
      "burstWorkflow",
      expect.objectContaining({ workflowId: "burst:chain-1:3", args: [approved] }),
    );
  });

  it("enqueues past the window", async () => {
    expect((await dispatcher.startRun("turn", ready("c5"))).isOk()).toBe(true);
    expect(client.signalWithStart).toHaveBeenCalledWith(
      "laneWorkflow",
      expect.objectContaining({ workflowId: "lane:conversation-turn:c5" }),
    );
  });
});

describe("concerns", () => {
  it("names the events that trigger or cancel a registered function", () => {
    expect(
      ["inbound/ready", "inbound/arrived", "conversation/idle"].map(dispatcher.concerns),
    ).toEqual([true, true, false]);
  });
});
