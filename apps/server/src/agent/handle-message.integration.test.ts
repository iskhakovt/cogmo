/**
 * `turnWorkflow` on the dev server over fake `TurnActivities`, scripted per
 * conversation: admission's outcomes, a plain turn through the turn lane,
 * tool groups by parallel safety and retry class, the degrade sources and the
 * cap, `turn_failed` and `stale`, each provider kind out of attempts and the
 * exit that follows, deliveries and telemetry emits out of attempts, a native
 * cancel and the lane's report of it, continue-as-new under a lowered history
 * bound, and no content in history.
 * The fakes make no model call, so the file has no cassette.
 */

import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import { WorkflowFailedError } from "@temporalio/client";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resultActivity } from "../temporal/activity.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../temporal/test/harness.js";
import { expectDefined } from "../test/assertions.js";
import { cooldownClearedEventId } from "./cooldown.js";
import type { CompleteIterationVerdict } from "./handle-message/complete-iteration.js";
import type { IterationCall, LlmIterationVerdict } from "./handle-message/llm-iteration.js";
import type { PreparedTurn } from "./handle-message/prepare-turn.js";
import type { ProviderFailureKind } from "./handle-message/provider-failure.js";
import type { SessionStream } from "./handle-message/reply-deliveries.js";
import { createTurnReportActivities } from "./handle-message/report-turn-failure.js";
import type { ToolCallVerdict } from "./handle-message/tool-call.js";
import {
  type AdmitTurnVerdict,
  conversationDegradedEventId,
  type FailTurnVerdict,
  type PersistTurnVerdict,
  type TurnActivities,
  type TurnFailKind,
  turnFailedWriteKey,
} from "./handle-message/turn-activities.js";
import { type TurnWorkflowResult, turnStateQuery } from "./handle-message.workflow.js";
import type { TurnStatusValue } from "./store/schema.js";
import { turnFunctions } from "./turn-functions.js";

/**
 * Content a fake puts where an activity's error text goes, as a provider's or
 * a statement's error carries content: no history may hold it.
 */
const MARKER = "planted-content-7c1e";

/** An activity error as content-bearing as a real one. */
function crash(what: string): Error {
  return new Error(`${what}: ${MARKER}`);
}

type LlmStep =
  LlmIterationVerdict | { fail: ProviderFailureKind } | { kind: "stale" } | { kind: "block" };

/** One conversation's scripted turn. */
interface Script {
  /** `throw`: every attempt fails, non-retryably. */
  admit: AdmitTurnVerdict | "not_found" | "throw";
  /** How long admission takes. */
  admitDelayMs: number;
  prepare: PreparedTurn | { fail: ProviderFailureKind };
  /** `llmIteration`'s answer by iteration, from 1; past the end, `continue`. */
  iterations: LlmStep[];
  /** A call's answer by position and attempt; a throw fails the attempt. */
  tool: (position: number, attempt: number) => ToolCallVerdict | "throw";
  /** `completeIteration`'s answer by iteration; absent, `continue`. */
  complete: Map<number, CompleteIterationVerdict>;
  persist: PersistTurnVerdict;
  /** Delivery ids whose send fails non-retryably. */
  failingDeliveries: Set<string>;
  /** `finishStream(failed)`: `throws` on every attempt, or `blocks` until cancelled. */
  failedStream: "closes" | "throws" | "blocks";
  /** Fail's attempts that throw before one commits. */
  failThrows: number;
  fail: FailTurnVerdict | "conversation_not_found";
  /** Fail's verdict for a kind listed here, in place of `fail`. */
  failByKind: Partial<Record<TurnFailKind, FailTurnVerdict>>;
  /** The turn workflow's failure notice terminates the workflow before it returns. */
  terminateOnNotice: boolean;
  /** The best-effort activities (the notices, `failDelivery`, `announceReply`) fail non-retryably. */
  bestEffortThrows: boolean;
  /** `loadTurnFlags`' status by call, from 0; past the end, `open`. */
  flags: TurnStatusValue[];
}

interface Call {
  activity: keyof TurnActivities;
  args: Record<string, unknown>;
  attempt: number;
  at: number;
}

/** The scripted admission's claim time. */
const ADMITTED_AT = "2026-12-21T09:00:00.000Z";

const scripts = new Map<string, Script>();
const turnToConversation = new Map<string, string>();
const calls = new Map<string, Call[]>();
/** Tool calls in flight per conversation, and the most at once. */
const inFlight = new Map<string, { now: number; max: number }>();

function script(overrides: Partial<Script>): Script {
  return {
    admit: { kind: "admitted", turnId: randomUUID(), admittedAt: ADMITTED_AT },
    admitDelayMs: 0,
    prepare: { kind: "prepared", voice: false },
    iterations: [{ kind: "final" }],
    tool: () => ({ kind: "ok" }),
    complete: new Map(),
    persist: {
      kind: "persisted",
      replyMessageId: randomUUID(),
      clearedCooldownEpoch: null,
      owedDeliveryIds: [],
    },
    failingDeliveries: new Set(),
    failedStream: "closes",
    failThrows: 0,
    fail: { kind: "failed", turnId: randomUUID() },
    failByKind: {},
    terminateOnNotice: false,
    bestEffortThrows: false,
    flags: [],
    ...overrides,
  };
}

function conversationOf(args: { conversationId?: unknown; turnId?: unknown }): string {
  if (typeof args.conversationId === "string") return args.conversationId;
  const turnId = typeof args.turnId === "string" ? args.turnId : "";
  return expectDefined(turnToConversation.get(turnId), `the conversation of turn ${turnId}`);
}

function record(activity: keyof TurnActivities, args: object): Script {
  const fields = { ...args };
  const conversationId = conversationOf(fields);
  const log = calls.get(conversationId) ?? [];
  log.push({ activity, args: fields, attempt: Context.current().info.attempt, at: Date.now() });
  calls.set(conversationId, log);
  return expectDefined(scripts.get(conversationId), `${conversationId}'s script`);
}

/** How many times `activity` ran for the conversation so far, this call included. */
function ranSoFar(conversationId: string, activity: keyof TurnActivities): number {
  return (calls.get(conversationId) ?? []).filter((c) => c.activity === activity).length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Heartbeat until the activity is cancelled, which rejects. */
async function untilCancelled(): Promise<never> {
  const context = Context.current();
  const beat = setInterval(() => context.heartbeat(), 200);
  try {
    await context.cancelled;
  } finally {
    clearInterval(beat);
  }
  throw new Error("unreachable: a cancelled activity rejects");
}

/** A best-effort activity: it records the call and fails non-retryably when the script says so. */
async function bestEffortCall(activity: keyof TurnActivities, args: object): Promise<void> {
  const s = record(activity, args);
  if (s.bestEffortThrows) throw ApplicationFailure.nonRetryable(`${activity}: ${MARKER}`, "Error");
}

/** A provider failure as `resultActivity` throws it: `provider_unavailable` retried, the rest not. */
const PROVIDER_DISPOSITIONS = {
  provider_unavailable: "retryable",
  auth: "non_retryable",
  billing: "non_retryable",
  bad_request: "non_retryable",
} as const;

const fakePrepareTurn = resultActivity(
  async (args: {
    turnId: string;
  }): Promise<Result<PreparedTurn, { kind: ProviderFailureKind }>> => {
    const s = record("prepareTurn", args);
    return "fail" in s.prepare ? err({ kind: s.prepare.fail }) : ok(s.prepare);
  },
  PROVIDER_DISPOSITIONS,
);

const fakeLlmIteration = resultActivity(
  async (args: {
    turnId: string;
    generation: number;
    iteration: number;
  }): Promise<Result<LlmIterationVerdict, { kind: ProviderFailureKind } | { kind: "stale" }>> => {
    const s = record("llmIteration", args);
    const step: LlmStep = s.iterations[args.iteration - 1] ?? { kind: "continue" };
    if ("fail" in step) return err({ kind: step.fail });
    return match(step)
      .returnType<Promise<Result<LlmIterationVerdict, { kind: "stale" }>>>()
      .with({ kind: "stale" }, async () => err({ kind: "stale" }))
      .with({ kind: "block" }, () => untilCancelled())
      .otherwise(async (verdict) => ok(verdict));
  },
  { ...PROVIDER_DISPOSITIONS, stale: "outcome" },
);

const activities: TurnActivities = {
  admitTurn: async (args) => {
    const s = record("admitTurn", args);
    await sleep(s.admitDelayMs);
    return match(s.admit)
      .returnType<Awaited<ReturnType<TurnActivities["admitTurn"]>>>()
      .with("not_found", () => ({ ok: false, error: { kind: "conversation_not_found" } }))
      .with("throw", () => {
        throw ApplicationFailure.nonRetryable(`admission: ${MARKER}`, "TypeError");
      })
      .with({ kind: "admitted" }, (admitted) => {
        turnToConversation.set(admitted.turnId, args.conversationId);
        return { ok: true, value: admitted };
      })
      .otherwise((verdict) => ({ ok: true, value: verdict }));
  },
  notifyInCooldown: (args) => bestEffortCall("notifyInCooldown", args),
  notifyTurnFailure: async (args) => {
    await bestEffortCall("notifyTurnFailure", args);
    const s = expectDefined(scripts.get(args.conversationId), "the script");
    const workflowId = Context.current().info.workflowExecution?.workflowId ?? "";
    // The turn workflow's notice, not the report's: terminate the turn while it runs.
    if (s.terminateOnNotice && workflowId.startsWith("handle-message:")) {
      await flow.temporal.client.workflow.getHandle(workflowId).terminate("test");
    }
  },
  prepareTurn: fakePrepareTurn,
  llmIteration: fakeLlmIteration,
  toolCall: async (args) => {
    const s = record("toolCall", args);
    const conversationId = conversationOf(args);
    const flight = inFlight.get(conversationId) ?? { now: 0, max: 0 };
    inFlight.set(conversationId, flight);
    flight.now += 1;
    flight.max = Math.max(flight.max, flight.now);
    try {
      await sleep(100);
      const verdict = s.tool(args.position, Context.current().info.attempt);
      if (verdict === "throw") throw crash("handler crashed");
      return verdict;
    } finally {
      flight.now -= 1;
    }
  },
  completeIteration: async (args) => {
    const s = record("completeIteration", args);
    return s.complete.get(args.iteration) ?? { kind: "continue" };
  },
  degradedReply: async (args) => {
    record("degradedReply", args);
  },
  finishStream: async (args) => {
    const s = record("finishStream", args);
    return match(args.ending)
      .returnType<Promise<{ sessions: SessionStream[] }>>()
      .with("complete", async () => ({
        sessions: [{ sessionId: randomUUID(), textCovered: false, mediaSent: [] }],
      }))
      .with("stopped", async () => ({ sessions: [] }))
      .with("failed", async () =>
        match(s.failedStream)
          .returnType<Promise<{ sessions: SessionStream[] }>>()
          .with("closes", async () => ({ sessions: [] }))
          .with("throws", async () => {
            throw crash("stream close failed");
          })
          // Not heartbeating, so a cancel never reaches it: it outlives the workflow's wait.
          .with("blocks", async () => {
            await sleep(5_000);
            return { sessions: [] };
          })
          .exhaustive(),
      )
      .exhaustive();
  },
  resolveReplyTargets: async (args) => {
    record("resolveReplyTargets", args);
    return { targets: [{ sessionId: randomUUID(), parts: ["text"], batch: false }] };
  },
  persistTurn: async (args) => record("persistTurn", args).persist,
  deliverToSession: async (args) => {
    const s = record("deliverToSession", args);
    if (s.failingDeliveries.has(args.deliveryId)) {
      throw ApplicationFailure.nonRetryable(`send failed: ${MARKER}`, "NothingToSend");
    }
    return { ok: true, value: { kind: "delivered" } };
  },
  failDelivery: async (args) => {
    await bestEffortCall("failDelivery", args);
    return { kind: "failed" };
  },
  announceReply: async (args) => {
    await bestEffortCall("announceReply", args);
    return { kind: "announced" };
  },
  loadTurnFlags: async (args) => {
    const s = record("loadTurnFlags", args);
    const seen = ranSoFar(conversationOf(args), "loadTurnFlags");
    return { status: s.flags[seen - 1] ?? "open", generation: 0 };
  },
  pauseTurn: async (args) => {
    record("pauseTurn", args);
    return { kind: "paused", generation: args.generation };
  },
  resumeTurn: async (args) => {
    record("resumeTurn", args);
    return { kind: "resumed" };
  },
  failTurnAndArm: async (args) => {
    const s = record("failTurnAndArm", args);
    if (ranSoFar(args.conversationId, "failTurnAndArm") <= s.failThrows) {
      throw crash("database unreachable");
    }
    const verdict = s.failByKind[args.kind] ?? s.fail;
    return verdict === "conversation_not_found"
      ? { ok: false, error: { kind: "conversation_not_found" } }
      : { ok: true, value: verdict };
  },
};

let flow: FlowHarness;

beforeAll(async () => {
  const reportActivities = createTurnReportActivities({
    failTurnAndArm: async (args) => {
      const written = await activities.failTurnAndArm(args);
      return written.ok ? ok(written.value) : err(written.error);
    },
  });
  flow = await startFlowHarness(
    turnFunctions().filter((fn) => fn.id === "handle-message" || fn.id === "report-turn-failure"),
    FLOW_CAPS,
    { activities: { ...activities, ...reportActivities } },
  );
});

afterAll(async () => {
  await flow?.close();
});

function wakeEvent(conversationId: string): FlowEventOf<"turn/wake"> {
  const readyId = `ready-${randomUUID()}`;
  return {
    name: "turn/wake",
    id: `turn-wake-${readyId}`,
    data: { conversationId, wakeEventId: readyId, origin: "window", triggerInboundId: null },
  };
}

interface Ran {
  conversationId: string;
  turnId: string;
  workflowId: string;
  result: TurnWorkflowResult;
  calls: Call[];
}

/** Start the turn workflow (or `workflowType`) directly for a scripted conversation and wait for it. */
async function runScripted(s: Script, workflowType: string): Promise<Ran> {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  const workflowId = flowWorkflowId("handle-message", event.id);
  const handle = await flow.temporal.client.workflow.start(workflowType, {
    taskQueue: flow.taskQueue,
    workflowId,
    args: [event],
  });
  const result: TurnWorkflowResult = await handle.result();
  return {
    conversationId,
    turnId: typeof s.admit === "object" && s.admit.kind === "admitted" ? s.admit.turnId : "",
    workflowId,
    result,
    calls: calls.get(conversationId) ?? [],
  };
}

/** A history as text, every payload's bytes decoded, so content in any payload shows. */
function readable(history: Parameters<typeof historyToJSON>[0]): string {
  const decoded: unknown = JSON.parse(historyToJSON(history), (key, value: unknown) =>
    key === "data" && typeof value === "string"
      ? Buffer.from(value, "base64").toString("utf8")
      : value,
  );
  return JSON.stringify(decoded);
}

function names(ran: { calls: Call[] }): string[] {
  return ran.calls.map((c) => c.activity);
}

function callsOf(ran: { calls: Call[] }, activity: keyof TurnActivities): Call[] {
  return ran.calls.filter((c) => c.activity === activity);
}

/** The events the run emitted, as the harness's Inngest side received them. */
function emitted(conversationId: string) {
  return flow.inngestSent.filter(
    (event) =>
      typeof event.data === "object" &&
      event.data !== null &&
      "conversationId" in event.data &&
      event.data.conversationId === conversationId,
  );
}

function tools(...plan: Array<[number, boolean, IterationCall["retry"]]>): LlmIterationVerdict {
  return {
    kind: "tools",
    calls: plan.map(([position, parallelSafe, retry]) => ({ position, parallelSafe, retry })),
  };
}

/** The epoch of the cooldown a scripted admission finds open. */
const COOLDOWN_EPOCH = "2026-05-19T12:00:00.000Z";

describe("turnWorkflow: admission", () => {
  it.each([
    [{ kind: "none" } as const, "none"],
    [{ kind: "deferred", turnId: randomUUID() } as const, "deferred"],
    [{ kind: "settled" } as const, "settled"],
    [{ kind: "cooldown", notify: false, lastErroredAt: COOLDOWN_EPOCH } as const, "cooldown"],
  ])("%o ends the run skipped, with nothing after admission", async (admit, reason) => {
    const ran = await runScripted(script({ admit }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "skipped", reason });
    expect(names(ran)).toEqual(["admitTurn"]);
  });

  it("sends the in-cooldown notice when admission owes it, for the cooldown admission found", async () => {
    const ran = await runScripted(
      script({ admit: { kind: "cooldown", notify: true, lastErroredAt: COOLDOWN_EPOCH } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "skipped", reason: "cooldown" });
    expect(names(ran)).toEqual(["admitTurn", "notifyInCooldown"]);
    expect(expectDefined(ran.calls[1], "notifyInCooldown").args).toEqual({
      conversationId: ran.conversationId,
      lastErroredAt: COOLDOWN_EPOCH,
    });
  });

  it("ends a run whose conversation is gone skipped", async () => {
    const ran = await runScripted(script({ admit: "not_found" }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "skipped", reason: "conversation_not_found" });
    expect(names(ran)).toEqual(["admitTurn"]);
  });

  it("passes the workflow id as the execution key and the wake's origin", async () => {
    const ran = await runScripted(script({ admit: { kind: "none" } }), "turnWorkflow");
    expect(expectDefined(ran.calls[0], "admitTurn").args).toEqual({
      conversationId: ran.conversationId,
      executionKey: ran.workflowId,
      wake: { origin: "window", triggerInboundId: null },
    });
  });
});

describe("turnWorkflow: a plain turn", () => {
  it("runs through the turn lane: admit, prepare, one iteration, the ending, deliveries, announce", async () => {
    const conversationId = randomUUID();
    const deliveries = [randomUUID(), randomUUID()];
    const s = script({
      persist: {
        kind: "persisted",
        replyMessageId: randomUUID(),
        clearedCooldownEpoch: null,
        owedDeliveryIds: deliveries,
      },
    });
    scripts.set(conversationId, s);
    const event = wakeEvent(conversationId);
    expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
    const workflowId = flowWorkflowId("handle-message", event.id);
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    const deadline = Date.now() + 20_000;
    let result: TurnWorkflowResult | undefined;
    while (result === undefined) {
      try {
        result = await handle.result();
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(result).toMatchObject({ status: "completed" });
    const ran = { calls: calls.get(conversationId) ?? [] };
    expect(names(ran)).toEqual([
      "admitTurn",
      "loadTurnFlags",
      "prepareTurn",
      "loadTurnFlags",
      "llmIteration",
      "finishStream",
      "resolveReplyTargets",
      "persistTurn",
      "deliverToSession",
      "deliverToSession",
      "announceReply",
    ]);
    expect(callsOf(ran, "deliverToSession").map((c) => c.args.deliveryId)).toEqual(deliveries);
    expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["complete"]);
    expect(await handle.query(turnStateQuery)).toEqual({ kind: "done", outcome: "completed" });
    await recordHistory(flow, "turn-plain", workflowId, null);
  });
});

describe("turnWorkflow: tools", () => {
  it("runs three parallel-safe calls at once, then the serial call, then closes the iteration", async () => {
    const ran = await runScripted(
      script({
        iterations: [
          tools([0, true, "safe"], [1, true, "in_settle"], [2, true, "safe"], [3, false, "once"]),
          { kind: "final" },
        ],
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(inFlight.get(ran.conversationId)?.max).toBe(3);
    const toolCalls = callsOf(ran, "toolCall");
    expect(toolCalls.map((c) => c.args.position)).toEqual(expect.arrayContaining([0, 1, 2, 3]));
    const serial = expectDefined(
      toolCalls.find((c) => c.args.position === 3),
      "the serial call",
    );
    const groupStarts = toolCalls.filter((c) => c.args.position !== 3).map((c) => c.at);
    // The group's calls take 100 ms each: the serial call starts once they ended.
    expect(serial.at).toBeGreaterThanOrEqual(Math.max(...groupStarts) + 90);
    expect(names(ran).slice(names(ran).lastIndexOf("toolCall") + 1, -1)).toEqual([
      "loadTurnFlags",
      "completeIteration",
      "loadTurnFlags",
      "llmIteration",
      "finishStream",
      "resolveReplyTargets",
      "persistTurn",
    ]);
    await recordHistory(flow, "turn-tools", ran.workflowId, null);
  });

  it("runs at most 50 calls of a longer parallel-safe group at once", async () => {
    const plan = Array.from({ length: 60 }, (_, i): [number, boolean, "safe"] => [i, true, "safe"]);
    const ran = await runScripted(
      script({ iterations: [tools(...plan), { kind: "final" }] }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "toolCall")).toHaveLength(60);
    // The worker also runs at most 50 activities at once, so the groups are
    // read from history: the calls each workflow task scheduled together.
    const history = await flow.temporal.client.workflow.getHandle(ran.workflowId).fetchHistory();
    const scheduledBy = (history.events ?? []).flatMap((event) => {
      const scheduled = event.activityTaskScheduledEventAttributes;
      return scheduled?.activityType?.name === "toolCall"
        ? [String(scheduled.workflowTaskCompletedEventId)]
        : [];
    });
    expect(Object.values(R.countBy(scheduledBy, R.identity()))).toEqual([50, 10]);
  });

  it("gives a once call one attempt and a safe call its retries, and closes the iteration either way", async () => {
    const ran = await runScripted(
      script({
        iterations: [tools([0, false, "once"], [1, false, "safe"]), { kind: "final" }],
        tool: (position, attempt) => (position === 0 || attempt === 1 ? "throw" : { kind: "ok" }),
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    const attempts = (position: number) =>
      callsOf(ran, "toolCall")
        .filter((c) => c.args.position === position)
        .map((c) => c.attempt);
    expect(attempts(0)).toEqual([1]);
    expect(attempts(1)).toEqual([1, 2]);
    expect(callsOf(ran, "completeIteration")).toHaveLength(1);
  });
});

describe("turnWorkflow: degraded endings", () => {
  it("ends on llmIteration's degrade with the degraded reply and emits conversation/degraded", async () => {
    const ran = await runScripted(
      script({ iterations: [{ kind: "degrade", reason: "refusal" }] }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "degradedReply").map((c) => c.args.reason)).toEqual(["refusal"]);
    expect(emitted(ran.conversationId)).toEqual([
      expect.objectContaining({
        name: "conversation/degraded",
        id: conversationDegradedEventId(ran.turnId),
        data: {
          conversationId: ran.conversationId,
          runId: ran.workflowId,
          triggerInboundId: null,
          subtype: "refusal",
          reason: "refusal",
        },
      }),
    ]);
  });

  it("ends on completeIteration's degrade", async () => {
    const ran = await runScripted(
      script({
        iterations: [tools([0, true, "safe"])],
        complete: new Map([[1, { kind: "degrade", reason: "stuck_loop" }]]),
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "degradedReply").map((c) => c.args.reason)).toEqual(["stuck_loop"]);
    expect(callsOf(ran, "llmIteration")).toHaveLength(1);
  });

  it("ends at the cap with the iteration_cap reply after 20 iterations", async () => {
    const ran = await runScripted(script({ iterations: [] }), "turnWorkflow");
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "llmIteration").map((c) => c.args.iteration)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(callsOf(ran, "degradedReply").map((c) => c.args.reason)).toEqual(["iteration_cap"]);
  });

  it("emits conversation/cooldown/cleared when the persist cleared an epoch", async () => {
    const epoch = new Date(Date.now() - 5_000).toISOString();
    const ran = await runScripted(
      script({
        persist: {
          kind: "persisted",
          replyMessageId: randomUUID(),
          clearedCooldownEpoch: epoch,
          owedDeliveryIds: [],
        },
      }),
      "turnWorkflow",
    );
    expect(emitted(ran.conversationId)).toEqual([
      expect.objectContaining({
        name: "conversation/cooldown/cleared",
        id: cooldownClearedEventId(ran.conversationId, epoch),
        data: expect.objectContaining({ conversationId: ran.conversationId, clearedBy: "success" }),
      }),
    ]);
  });
});

describe("turnWorkflow: a turn another writer settled", () => {
  it.each<[string, Partial<Script>]>([
    ["prepareTurn", { prepare: { kind: "turn_failed" } }],
    ["llmIteration", { iterations: [{ kind: "turn_failed" }] }],
    [
      "completeIteration",
      {
        iterations: [tools([0, true, "safe"])],
        complete: new Map([[1, { kind: "turn_failed" }]]),
      },
    ],
    ["persistTurn", { persist: { kind: "turn_failed" } }],
  ])("ends superseded on %s's turn_failed, with no exit", async (_, overrides) => {
    const ran = await runScripted(script(overrides), "turnWorkflow");
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran)).not.toContain("failTurnAndArm");
    expect(names(ran)).not.toContain("notifyTurnFailure");
  });

  it("ends superseded when decide reads the turn terminal", async () => {
    const ran = await runScripted(script({ flags: ["open", "failed"] }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran)).not.toContain("llmIteration");
  });

  it("runs decide on llmIteration's stale: a terminal turn ends superseded", async () => {
    const ran = await runScripted(
      script({ iterations: [{ kind: "stale" }], flags: ["open", "open", "completed"] }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "superseded", turnId: ran.turnId });
    expect(names(ran).slice(-2)).toEqual(["llmIteration", "loadTurnFlags"]);
  });

  it("fails an open turn whose iteration reads stale as internal", async () => {
    const ran = await runScripted(script({ iterations: [{ kind: "stale" }] }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "failed", kind: "internal" });
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["internal"]);
  });
});

describe("turnWorkflow: the exit", () => {
  it.each<ProviderFailureKind>(["provider_unavailable", "auth", "billing", "bad_request"])(
    "fails the turn with %s out of attempts: stream closed failed, Fail, entered, the notice",
    async (kind) => {
      const turnId = randomUUID();
      const ran = await runScripted(
        script({
          admit: { kind: "admitted", turnId, admittedAt: ADMITTED_AT },
          iterations: [{ fail: kind }],
          fail: {
            kind: "armed",
            turnId,
            lastErroredAt: new Date().toISOString(),
            cooldownSeconds: 60,
            consecutiveFailures: 1,
            causeClass: kind === "provider_unavailable" ? "A" : "B",
          },
        }),
        "turnWorkflow",
      );
      expect(ran.result).toEqual({ status: "failed", kind });
      expect(callsOf(ran, "llmIteration")).toHaveLength(kind === "provider_unavailable" ? 3 : 1);
      expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
      expect(callsOf(ran, "finishStream").map((c) => c.args.ending)).toEqual(["failed"]);
      expect(expectDefined(callsOf(ran, "failTurnAndArm")[0], "Fail").args).toEqual({
        conversationId: ran.conversationId,
        executionKey: ran.workflowId,
        kind,
        writeKey: turnFailedWriteKey(ran.workflowId),
      });
      expect(expectDefined(callsOf(ran, "notifyTurnFailure")[0], "notice").args).toEqual({
        conversationId: ran.conversationId,
        turnId,
      });
      expect(emitted(ran.conversationId)).toEqual([
        expect.objectContaining({
          name: "conversation/cooldown/entered",
          id: `cooldown-entered-${turnFailedWriteKey(ran.workflowId)}`,
          data: expect.objectContaining({ runId: ran.workflowId, consecutiveFailures: 1 }),
        }),
      ]);
      if (kind === "bad_request") await recordHistory(flow, "turn-failed", ran.workflowId, null);
    },
  );

  it("fails the turn with prepareTurn's terminal kind", async () => {
    const ran = await runScripted(script({ prepare: { fail: "bad_request" } }), "turnWorkflow");
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(ran)).not.toContain("llmIteration");
  });

  it("logs a failed stream close out of attempts and still commits Fail", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], failedStream: "throws" }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(callsOf(ran, "finishStream")).toHaveLength(3);
    expect(callsOf(ran, "failTurnAndArm")).toHaveLength(1);
  });

  it("retries Fail past five attempts until it commits", { timeout: 90_000 }, async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "auth" }], failThrows: 5 }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "auth" });
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.attempt)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(names(ran)).toContain("notifyTurnFailure");
  });

  it("sends no notice for a turn Fail finds already terminal", async () => {
    const ran = await runScripted(
      script({
        iterations: [{ fail: "bad_request" }],
        fail: { kind: "settled", turnId: randomUUID(), status: "completed" },
      }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(ran)).not.toContain("notifyTurnFailure");
  });

  it("fails a turn whose admission ran out of attempts by its key, naming Fail's turn in the notice", async () => {
    const turnId = randomUUID();
    const ran = await runScripted(
      script({ admit: "throw", fail: { kind: "failed", turnId } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "internal" });
    expect(names(ran)).toEqual(["admitTurn", "failTurnAndArm", "notifyTurnFailure"]);
    expect(expectDefined(callsOf(ran, "notifyTurnFailure")[0], "notice").args).toEqual({
      conversationId: ran.conversationId,
      turnId,
    });
  });
});

describe("turnWorkflow: deliveries", () => {
  it("fails a delivery out of attempts and delivers the rest", async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const ran = await runScripted(
      script({
        persist: {
          kind: "persisted",
          replyMessageId: randomUUID(),
          clearedCooldownEpoch: null,
          owedDeliveryIds: [first, second],
        },
        failingDeliveries: new Set([first]),
      }),
      "turnWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "failDelivery").map((c) => c.args.deliveryId)).toEqual([first]);
    expect(callsOf(ran, "deliverToSession").map((c) => c.args.deliveryId)).toEqual([first, second]);
    expect(names(ran).at(-1)).toBe("announceReply");
  });
});

describe("turnWorkflow: the exit's other outcomes", () => {
  it.each<[string, Script["fail"]]>([
    ["superseded", { kind: "superseded" }],
    ["conversation_not_found", "conversation_not_found"],
  ])("sends no notice when Fail reads %s, and still ends failed", async (_, fail) => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], fail }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(ran).at(-1)).toBe("failTurnAndArm");
  });

  it("names the admitted turn in the notice when Fail finds no turn under the key", async () => {
    const ran = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], fail: { kind: "no_turn" } }),
      "turnWorkflow",
    );
    expect(ran.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(expectDefined(callsOf(ran, "notifyTurnFailure")[0], "notice").args).toEqual({
      conversationId: ran.conversationId,
      turnId: ran.turnId,
    });
  });

  it("goes on past every best-effort activity out of attempts", async () => {
    const cooldown = await runScripted(
      script({
        admit: { kind: "cooldown", notify: true, lastErroredAt: COOLDOWN_EPOCH },
        bestEffortThrows: true,
      }),
      "turnWorkflow",
    );
    expect(cooldown.result).toEqual({ status: "skipped", reason: "cooldown" });

    const delivery = randomUUID();
    const completed = await runScripted(
      script({
        persist: {
          kind: "persisted",
          replyMessageId: randomUUID(),
          clearedCooldownEpoch: null,
          owedDeliveryIds: [delivery],
        },
        failingDeliveries: new Set([delivery]),
        bestEffortThrows: true,
      }),
      "turnWorkflow",
    );
    expect(completed.result).toMatchObject({ status: "completed" });
    expect(names(completed).slice(-3)).toEqual([
      "deliverToSession",
      "failDelivery",
      "announceReply",
    ]);

    const failed = await runScripted(
      script({ iterations: [{ fail: "bad_request" }], bestEffortThrows: true }),
      "turnWorkflow",
    );
    expect(failed.result).toEqual({ status: "failed", kind: "bad_request" });
    expect(names(failed).at(-1)).toBe("notifyTurnFailure");
  });

  it("delivers, notifies and ends while the telemetry emits run out of attempts", async () => {
    const turnId = randomUUID();
    const delivery = randomUUID();
    flow.inngestFaults.remaining = 1_000;
    try {
      const completed = await runScripted(
        script({
          iterations: [{ kind: "degrade", reason: "refusal" }],
          persist: {
            kind: "persisted",
            replyMessageId: randomUUID(),
            clearedCooldownEpoch: new Date(Date.now() - 5_000).toISOString(),
            owedDeliveryIds: [delivery],
          },
        }),
        "turnWorkflow",
      );
      expect(completed.result).toMatchObject({ status: "completed" });
      expect(names(completed).slice(-2)).toEqual(["deliverToSession", "announceReply"]);

      const failed = await runScripted(
        script({
          admit: { kind: "admitted", turnId, admittedAt: ADMITTED_AT },
          iterations: [{ fail: "auth" }],
          fail: {
            kind: "armed",
            turnId,
            lastErroredAt: new Date().toISOString(),
            cooldownSeconds: 60,
            consecutiveFailures: 1,
            causeClass: "B",
          },
        }),
        "turnWorkflow",
      );
      expect(failed.result).toEqual({ status: "failed", kind: "auth" });
      expect(names(failed).at(-1)).toBe("notifyTurnFailure");
      for (const ran of [completed, failed]) expect(emitted(ran.conversationId)).toEqual([]);
    } finally {
      flow.inngestFaults.remaining = 0;
    }
  });
});

/** Start a scripted turn, cancel it once `activity` has started, and wait for it to close. */
async function cancelDuring(
  s: Script,
  activity: keyof TurnActivities,
): Promise<{ failure: unknown; calls: Call[] }> {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  const handle = await flow.temporal.client.workflow.start("turnWorkflow", {
    taskQueue: flow.taskQueue,
    workflowId: flowWorkflowId("handle-message", event.id),
    args: [event],
  });
  const deadline = Date.now() + 15_000;
  while (ranSoFar(conversationId, activity) === 0) {
    if (Date.now() > deadline) throw new Error(`${activity} never started`);
    await sleep(50);
  }
  await handle.cancel();
  const failure = await handle.result().then(
    () => null,
    (error: unknown) => error,
  );
  return { failure, calls: calls.get(conversationId) ?? [] };
}

function expectCancelled(failure: unknown): void {
  expect(failure).toBeInstanceOf(WorkflowFailedError);
  expect(failure instanceof WorkflowFailedError && failure.cause).toBeInstanceOf(CancelledFailure);
}

describe("turnWorkflow: a native cancel", () => {
  it("fails the turn cancelled through a non-cancellable exit, sends the notice with no report and ends cancelled", async () => {
    const turnId = randomUUID();
    const ran = await cancelDuring(
      script({
        admit: { kind: "admitted", turnId, admittedAt: ADMITTED_AT },
        iterations: [{ kind: "block" }],
        fail: { kind: "failed", turnId },
      }),
      "llmIteration",
    );
    expectCancelled(ran.failure);
    expect(names(ran).slice(-3)).toEqual(["finishStream", "failTurnAndArm", "notifyTurnFailure"]);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
    expect(callsOf(ran, "notifyTurnFailure").map((c) => c.args)).toEqual([
      { conversationId: expect.any(String), turnId },
    ]);
  });

  it("turns an exit cancelled during its stream close into the cancel's exit", async () => {
    const ran = await cancelDuring(
      script({ iterations: [{ fail: "bad_request" }], failedStream: "blocks" }),
      "finishStream",
    );
    expectCancelled(ran.failure);
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
    expect(names(ran).slice(-2)).toEqual(["failTurnAndArm", "notifyTurnFailure"]);
  });

  it("rethrows a cancel that arrived while admission opened no turn, writing no exit", async () => {
    const ran = await cancelDuring(
      script({ admit: { kind: "none" }, admitDelayMs: 1_000 }),
      "admitTurn",
    );
    expectCancelled(ran.failure);
    expect(names(ran)).toEqual(["admitTurn"]);
  });
});

/**
 * Start a scripted turn through the turn lane, cancel its job once `activity`
 * has started, and wait for the lane's report of it to close.
 */
async function cancelOnLane(s: Script, activity: keyof TurnActivities): Promise<{ calls: Call[] }> {
  const conversationId = randomUUID();
  scripts.set(conversationId, s);
  const event = wakeEvent(conversationId);
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  const jobId = flowWorkflowId("handle-message", event.id);
  await until(() => ranSoFar(conversationId, activity) > 0, 15_000);
  const job = flow.temporal.client.workflow.getHandle(jobId);
  const { runId } = await job.describe();
  await job.cancel();
  const reportId = `report-turn-failure:failed:${jobId}@${runId}`;
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(reportId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  await flow.temporal.client.workflow.getHandle(reportId).result();
  return { calls: calls.get(conversationId) ?? [] };
}

/** Fail's calls by kind and the notices by turn, in the order they ran. */
function exitCalls(ran: { calls: Call[] }): Array<[string, unknown]> {
  return ran.calls.flatMap((c) =>
    match(c.activity)
      .returnType<Array<[string, unknown]>>()
      .with("failTurnAndArm", (activity) => [[activity, c.args.kind]])
      .with("notifyTurnFailure", (activity) => [[activity, c.args.turnId]])
      .otherwise(() => []),
  );
}

describe("turnWorkflow: a native cancel and the lane's report", () => {
  it("sends one failure notice for a cancelled turn: the exit's, the report's Fail replaying it", async () => {
    const turnId = randomUUID();
    const ran = await cancelOnLane(
      script({
        admit: { kind: "admitted", turnId, admittedAt: ADMITTED_AT },
        iterations: [{ kind: "block" }],
        fail: { kind: "failed", turnId },
      }),
      "llmIteration",
    );
    expect(exitCalls(ran)).toEqual([
      ["failTurnAndArm", "cancelled"],
      ["notifyTurnFailure", turnId],
      ["failTurnAndArm", "cancelled"],
    ]);
  });

  it("sends one failure notice when the run is terminated after its cancel exit notified", async () => {
    const turnId = randomUUID();
    const ran = await cancelOnLane(
      script({
        admit: { kind: "admitted", turnId, admittedAt: ADMITTED_AT },
        iterations: [{ kind: "block" }],
        fail: { kind: "failed", turnId },
        failByKind: { terminated: { kind: "settled", turnId, status: "failed" } },
        terminateOnNotice: true,
      }),
      "llmIteration",
    );
    expect(exitCalls(ran)).toEqual([
      ["failTurnAndArm", "cancelled"],
      ["notifyTurnFailure", turnId],
      ["failTurnAndArm", "terminated"],
    ]);
  });

  it("sends no failure notice for a cancelled run that opened no turn", async () => {
    const ran = await cancelOnLane(
      script({ admit: { kind: "none" }, admitDelayMs: 1_000, fail: { kind: "no_turn" } }),
      "admitTurn",
    );
    expect(callsOf(ran, "failTurnAndArm").map((c) => c.args.kind)).toEqual(["cancelled"]);
    expect(callsOf(ran, "notifyTurnFailure")).toEqual([]);
  });
});

describe("turnWorkflow: continue-as-new", () => {
  it("continues as new at an iteration boundary past the history bound and runs each iteration once", async () => {
    const ran = await runScripted(
      script({
        iterations: [
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "continue" },
          { kind: "final" },
        ],
      }),
      "turnContinueAsNewTestWorkflow",
    );
    expect(ran.result).toMatchObject({ status: "completed" });
    expect(callsOf(ran, "llmIteration").map((c) => c.args.iteration)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(callsOf(ran, "admitTurn")).toHaveLength(1);
    expect(callsOf(ran, "prepareTurn")).toHaveLength(1);
    const runs: string[] = [];
    for await (const run of flow.temporal.client.workflow.list({
      query: `WorkflowId = "${ran.workflowId}"`,
    })) {
      runs.push(run.status.name);
    }
    expect(runs).toContain("CONTINUED_AS_NEW");
    await recordHistory(flow, "turn-continue-as-new", ran.workflowId, "CONTINUED_AS_NEW");
  });
});

describe("turnWorkflow: history", () => {
  it("holds no content an activity's error carried, across tools, a degrade and a failure", async () => {
    const tooled = await runScripted(
      script({
        iterations: [
          tools([0, true, "safe"], [1, false, "once"]),
          { kind: "degrade", reason: "refusal" },
        ],
        tool: (position) => (position === 1 ? "throw" : { kind: "ok" }),
      }),
      "turnWorkflow",
    );
    const failed = await runScripted(
      script({
        iterations: [{ fail: "bad_request" }],
        failedStream: "throws",
        failThrows: 1,
        bestEffortThrows: true,
      }),
      "turnWorkflow",
    );
    for (const ran of [tooled, failed]) {
      const history = await flow.temporal.client.workflow.getHandle(ran.workflowId).fetchHistory();
      const text = readable(history);
      expect(text).toContain(ran.conversationId);
      expect(text).not.toContain(MARKER);
    }
  });
});
