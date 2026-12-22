/**
 * `/repair`'s path to a paused turn on the dev server: a
 * `turn/resume.requested` through the dispatcher starts `resume-paused-turn`,
 * whose `resumePausedTurn` sends `turnControl { resume_now }` to the turn's
 * workflow over the client, and the turn resumes long before its one-minute
 * pause timer. A request for another generation is rejected, and one for a
 * turn whose workflow has closed is `not_running`. A send no worker answers
 * ends `unreachable` at its deadline. The turn's activities are fakes that
 * make no model call, so the file has no cassette.
 */

import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { resultActivity } from "../../temporal/activity.js";
import { buildTurnResumeRequestedEvent } from "../../temporal/events.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx, turnFixture } from "../../test/factories.js";
import type { LlmIterationVerdict } from "../handle-message/llm-iteration.js";
import type { TurnActivities } from "../handle-message/turn-activities.js";
import { type TurnPhase, turnStateQuery } from "../handle-message/turn-body.js";
import type { TurnWorkflowResult } from "../handle-message.workflow.js";
import type { ResumePausedTurnResult } from "../resume-paused-turn.workflow.js";
import type { TurnStatusValue } from "../store/schema.js";
import type { TurnStore } from "../store/turns.js";
import { turnFunctions } from "../turn-functions.js";
import { createResumePausedTurnActivities } from "./resume-paused-turn.js";
import { PHASE_RETRIES, systemTimer, temporalTurnControl } from "./send-turn-control.js";

/** One turn's state as the fakes keep it. */
interface FakeTurn {
  conversationId: string;
  executionKey: string;
  status: TurnStatusValue;
  generation: number;
  activities: string[];
}

const turns = new Map<string, FakeTurn>();
const byConversation = new Map<string, string>();

function turnOf(args: { turnId?: unknown; conversationId?: unknown }): FakeTurn {
  const turnId =
    typeof args.turnId === "string"
      ? args.turnId
      : (byConversation.get(String(args.conversationId)) ?? "");
  return expectDefined(turns.get(turnId), `turn ${turnId}`);
}

function ran(activity: string, args: object): FakeTurn {
  const turn = turnOf({ ...args });
  turn.activities.push(activity);
  return turn;
}

/** `llmIteration` pauses the turn with `auth` once, then answers `final`. */
const activities: TurnActivities = {
  admitTurn: async (args) => {
    const turnId = randomUUID();
    turns.set(turnId, {
      conversationId: args.conversationId,
      executionKey: args.executionKey,
      status: "open",
      generation: 0,
      activities: ["admitTurn"],
    });
    byConversation.set(args.conversationId, turnId);
    return { ok: true, value: { kind: "admitted", turnId, admittedAt: new Date().toISOString() } };
  },
  notifyInCooldown: async () => undefined,
  notifyTurnFailure: async (args) => {
    ran("notifyTurnFailure", args);
  },
  prepareTurn: resultActivity(async (args: { turnId: string }) => {
    ran("prepareTurn", args);
    return ok({ kind: "prepared" as const, voice: false });
  }, {}),
  llmIteration: resultActivity(
    async (args: {
      turnId: string;
      generation: number;
    }): Promise<Result<LlmIterationVerdict, { kind: "auth" } | { kind: "stale" }>> => {
      ran("llmIteration", args);
      return args.generation === 0 ? err({ kind: "auth" }) : ok({ kind: "final" });
    },
    { auth: "non_retryable", stale: "outcome" },
  ),
  toolCall: async () => ({ kind: "ok" }),
  completeIteration: async () => ({ kind: "continue" }),
  degradedReply: async () => undefined,
  finishStream: async (args) => {
    ran("finishStream", args);
    return { sessions: [] };
  },
  resolveReplyTargets: async () => ({ targets: [] }),
  persistTurn: async (args) => {
    const turn = ran("persistTurn", args);
    turn.status = "completed";
    return {
      kind: "persisted",
      replyMessageId: randomUUID(),
      clearedCooldownEpoch: null,
      owedDeliveryIds: [],
      stage: null,
    };
  },
  deliverToSession: async () => ({ ok: true, value: { kind: "delivered" } }),
  failDelivery: async () => ({ kind: "failed" }),
  announceReply: async () => ({ kind: "announced" }),
  loadTurnFlags: async (args) => {
    const turn = turnOf(args);
    return { status: turn.status, generation: turn.generation, interruptRequested: false };
  },
  pauseTurn: async (args) => {
    const turn = ran("pauseTurn", args);
    if (turn.status === "open" && turn.generation === args.generation - 1) {
      turn.status = "paused";
      turn.generation = args.generation;
    }
    return { kind: "paused", generation: turn.generation };
  },
  resumeTurn: async (args) => {
    const turn = ran("resumeTurn", args);
    if (turn.status === "paused" && turn.generation === args.generation) turn.status = "open";
    return { kind: "resumed" };
  },
  failTurnAndArm: async (args) => {
    const turn = ran("failTurnAndArm", args);
    turn.status = "failed";
    return {
      ok: true,
      value: {
        kind: "failed",
        turnId: byConversation.get(turn.conversationId) ?? "",
        stageRun: null,
      },
    };
  },
  // No turn here records a request to stop it.
  interruptTurn: async () => {
    throw new Error("interruptTurn: not scripted");
  },
};

let flow: FlowHarness;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeAll(async () => {
  const turnStore = mock<Pick<TurnStore, "getTurn">>();
  turnStore.getTurn.mockImplementation(async (_tx, turnId) => {
    const turn = turns.get(turnId);
    if (turn === undefined) return undefined;
    return turnFixture("paused", { id: turnId, executionKey: turn.executionKey });
  });
  flow = await startFlowHarness(
    turnFunctions().filter((fn) => fn.id === "handle-message" || fn.id === "resume-paused-turn"),
    FLOW_CAPS,
    {
      activities: {
        ...activities,
        notifyPaused: async () => undefined,
        ...createResumePausedTurnActivities({
          runInTx: fakeRunInTx,
          turnStore,
          // The harness's client exists only once `startFlowHarness` returns.
          turnControl: {
            send: (send) => temporalTurnControl(flow.temporal.client.workflow).send(send),
          },
          phaseRetry: { ...PHASE_RETRIES, wait: sleep },
          timer: systemTimer(),
        }),
      },
    },
  );
});

afterAll(async () => {
  await flow?.close();
});

/** Wake a conversation through the turn lane and wait for its turn to pause. */
async function pausedTurn(): Promise<{ turnId: string; turn: FakeTurn; workflowId: string }> {
  const conversationId = randomUUID();
  const readyId = `ready-${randomUUID()}`;
  const wake: FlowEventOf<"turn/wake"> = {
    name: "turn/wake",
    id: `turn-wake-${readyId}`,
    data: { conversationId, wakeEventId: readyId, origin: "window", triggerInboundId: null },
  };
  expect((await flow.dispatcher.emit([wake])).isOk()).toBe(true);
  const workflowId = flowWorkflowId("handle-message", wake.id);
  const handle = flow.temporal.client.workflow.getHandle(workflowId);
  await until(async () => {
    try {
      const phase: TurnPhase = await handle.query(turnStateQuery);
      return phase.kind === "paused";
    } catch {
      return false;
    }
  }, 15_000);
  const turnId = expectDefined(byConversation.get(conversationId), "the admitted turn");
  return { turnId, turn: expectDefined(turns.get(turnId), "the turn"), workflowId };
}

/** Record `/repair`'s request for the turn's pause `generation` and wait for its verdict. */
async function requestResume(
  turnId: string,
  generation: number,
): Promise<{ verdict: ResumePausedTurnResult; workflowId: string }> {
  const turn = expectDefined(turns.get(turnId), "the turn");
  const event = buildTurnResumeRequestedEvent({
    conversationId: turn.conversationId,
    turnId,
    generation,
  });
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  const workflowId = flowWorkflowId("resume-paused-turn", event.id);
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(workflowId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  const verdict: ResumePausedTurnResult = await flow.temporal.client.workflow
    .getHandle(workflowId)
    .result();
  return { verdict, workflowId };
}

describe("resume-paused-turn", () => {
  it("resumes a paused turn on /repair's request, long before its pause timer, and the turn completes", async () => {
    const { turnId, turn, workflowId } = await pausedTurn();
    const requestedAt = Date.now();
    const resumed = await requestResume(turnId, 1);
    expect(resumed.verdict).toEqual({ kind: "resumed" });
    const result: TurnWorkflowResult = await flow.temporal.client.workflow
      .getHandle(workflowId)
      .result();
    expect(result).toMatchObject({ status: "completed", turnId });
    expect(Date.now() - requestedAt).toBeLessThan(30_000);
    expect(turn.activities.filter((a) => a === "resumeTurn")).toHaveLength(1);
    expect(turn.activities.filter((a) => a === "llmIteration")).toHaveLength(2);
    await recordHistory(flow, "resume-paused-turn", resumed.workflowId, null);
  });

  it("rejects a request for another generation and leaves the turn paused", async () => {
    const { turnId, turn, workflowId } = await pausedTurn();
    const stale = await requestResume(turnId, 2);
    expect(stale.verdict).toEqual({ kind: "rejected", reason: "stale_generation" });
    expect(turn.activities).not.toContain("resumeTurn");
    const phase: TurnPhase = await flow.temporal.client.workflow
      .getHandle(workflowId)
      .query(turnStateQuery);
    expect(phase).toMatchObject({ kind: "paused", generation: 1 });
    await flow.temporal.client.workflow.getHandle(workflowId).terminate("test");
  });

  it("is not_running for a turn whose workflow has closed", async () => {
    const { turnId, workflowId } = await pausedTurn();
    await flow.temporal.client.workflow.getHandle(workflowId).terminate("test");
    const closed = await requestResume(turnId, 1);
    expect(closed.verdict).toEqual({ kind: "not_running" });
  });

  it("ends a send no worker answers unreachable at its deadline", async () => {
    const readyId = `ready-${randomUUID()}`;
    const wake: FlowEventOf<"turn/wake"> = {
      name: "turn/wake",
      id: `turn-wake-${readyId}`,
      data: {
        conversationId: randomUUID(),
        wakeEventId: readyId,
        origin: "window",
        triggerInboundId: null,
      },
    };
    const workflowId = flowWorkflowId("handle-message", wake.id);
    // A task queue no worker polls: the update is never accepted.
    const handle = await flow.temporal.client.workflow.start("turnWorkflow", {
      taskQueue: `unpolled-${randomUUID()}`,
      workflowId,
      args: [wake],
    });
    try {
      const sentAt = Date.now();
      const sent = await Promise.race([
        temporalTurnControl(flow.temporal.client.workflow).send({
          executionKey: workflowId,
          updateId: randomUUID(),
          request: { action: "abandon" },
          deadline: systemTimer().start(2_000),
        }),
        sleep(10_000).then(() => "no answer within 10 s"),
      ]);
      expect(sent).toEqual(err({ kind: "unreachable" }));
      expect(Date.now() - sentAt).toBeLessThan(5_000);
    } finally {
      await handle.terminate("test");
    }
  });
});
