import { describe, expect, it } from "vitest";
import { CODING_TASK_FAILURE_REASONS } from "../agent/coding/types.js";
import { MAX_GATE_REMINDERS } from "../agent/pipeline/types.js";
import { turnDegradeReason } from "../agent/store/schema.js";
import { SKILL_RISK_REASONS } from "../skills/risk-reasons.js";
import { skillRiskTier } from "../skills/store/schema.js";
import { SKILL_EFFECTS } from "../skills/types.js";
import { boundaryResolvedReason } from "../transport/boundary/resolved-reason.js";
import {
  boundaryResolvedEvent,
  buildConversationCooldownClearedEvent,
  buildTurnResumeRequestedEvent,
  buildTurnWakeEvent,
  codingTaskFailed,
  conversationDegraded,
  inboundArrived,
  inboundReady,
  parsePipelineGateKey,
  pipelineGateKey,
  pipelineGatePending,
  pipelineGateResolved,
  responseReady,
  skillsDeployOutcome,
  turnResumeRequested,
  turnWake,
} from "./events.js";

describe("inboundArrived", () => {
  it("creates a valid event", () => {
    const event = inboundArrived.create({
      conversationId: "conv-1",
      inboundMessageId: "inbound-1",
    });

    expect(event.name).toBe("inbound/arrived");
    expect(event.data.conversationId).toBe("conv-1");
    expect(event.data.inboundMessageId).toBe("inbound-1");
  });
});

describe("inbound/ready", () => {
  const base = { conversationId: "conv-1" };

  it("parses one shape per origin", () => {
    for (const data of [
      { ...base, triggerInboundId: "in-1" },
      { ...base, triggerInboundId: null, origin: "window" },
      { ...base, triggerInboundId: null, origin: "settlement", turnId: "turn-1" },
    ]) {
      expect(inboundReady.schema.parse(data)).toEqual(data);
    }
  });

  it("refuses a settlement wake without its turn, a turn on any other wake, and an origin it has no shape for", () => {
    for (const data of [
      { ...base, triggerInboundId: null, origin: "settlement" },
      { ...base, triggerInboundId: "in-1", turnId: "turn-1" },
      { ...base, triggerInboundId: "in-1", origin: "window", turnId: "turn-1" },
      { ...base, triggerInboundId: "in-1", origin: "maxwait" },
    ]) {
      expect(inboundReady.schema.safeParse(data).success).toBe(false);
    }
  });
});

describe("turn/wake", () => {
  const base = { conversationId: "conv-1" };

  it.each([
    {
      name: "a window wake with no origin",
      ready: { ...base, triggerInboundId: "in-1" },
      wake: { ...base, origin: "window", triggerInboundId: "in-1" },
    },
    {
      name: "a triggerless window wake",
      ready: { ...base, triggerInboundId: null, origin: "window" },
      wake: { ...base, origin: "window", triggerInboundId: null },
    },
    {
      name: "a settlement wake",
      ready: { ...base, triggerInboundId: null, origin: "settlement", turnId: "turn-1" },
      wake: { ...base, origin: "settlement", triggerInboundId: null, turnId: "turn-1" },
    },
    {
      name: "a lapse wake",
      ready: { ...base, triggerInboundId: null, origin: "cooldown_lapse" },
      wake: { ...base, origin: "cooldown_lapse", triggerInboundId: null },
    },
  ] as const)("routes $name to its origin's shape, keyed on the routed wake", ({ ready, wake }) => {
    const { name, id, data } = buildTurnWakeEvent({ id: "ready-1", data: ready });

    expect({ name, id, data }).toEqual({
      name: "turn/wake",
      id: "turn-wake-ready-1",
      data: { ...wake, wakeEventId: "ready-1" },
    });
    expect(turnWake.schema.parse(data)).toEqual(data);
  });

  it("refuses a wake without its origin or wake id, and a field of another origin", () => {
    const wake = { ...base, wakeEventId: "ready-1" };
    for (const data of [
      { ...base, origin: "window", triggerInboundId: null },
      { ...wake, triggerInboundId: "in-1" },
      { ...wake, origin: "window", triggerInboundId: "in-1", turnId: "turn-1" },
      { ...wake, origin: "settlement", triggerInboundId: null },
      { ...wake, origin: "cooldown_lapse", triggerInboundId: "in-1" },
      { ...wake, wakeEventId: "", origin: "window", triggerInboundId: null },
    ]) {
      expect(turnWake.schema.safeParse(data).success).toBe(false);
    }
  });
});

describe("turn/resume.requested", () => {
  const data = { conversationId: "conv-1", turnId: "turn-1", generation: 2 };

  it("is keyed on the turn and the generation, one id per pause", () => {
    const { name, id, data: built } = buildTurnResumeRequestedEvent(data);

    expect({ name, id, data: built }).toEqual({
      name: "turn/resume.requested",
      id: "turn-resume-turn-1-2",
      data,
    });
    expect(buildTurnResumeRequestedEvent({ ...data, generation: 3 }).id).toBe(
      "turn-resume-turn-1-3",
    );
  });

  it("refuses a generation before the first pause, a fractional one, and any other field", () => {
    for (const bad of [
      { ...data, generation: 0 },
      { ...data, generation: 1.5 },
      { conversationId: "conv-1", turnId: "turn-1" },
      { ...data, executionKey: "handle-message:k" },
    ]) {
      expect(turnResumeRequested.schema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("responseReady", () => {
  it("creates a valid event", () => {
    const event = responseReady.create({
      conversationId: "conv-1",
      messageId: "msg-1",
    });

    expect(event.name).toBe("response/ready");
    expect(event.data.messageId).toBe("msg-1");
  });
});

describe("buildConversationCooldownClearedEvent", () => {
  it("bakes in the required dedup id", () => {
    const event = buildConversationCooldownClearedEvent(
      {
        conversationId: "conv-1",
        clearedBy: "success",
        elapsedCooldownSeconds: 42,
      },
      "cooldown-cleared-conv-1-2026-05-19T12:00:00.000Z",
    );
    expect(event.name).toBe("conversation/cooldown/cleared");
    expect(event.id).toBe("cooldown-cleared-conv-1-2026-05-19T12:00:00.000Z");
  });
});

describe("pipeline gate keys", () => {
  it("splits a key back into the stage and iteration it names", () => {
    const runId = "019d0000-0000-7000-8000-0000000000aa";
    expect(parsePipelineGateKey(pipelineGateKey(runId, 12, 3))).toEqual({
      stageIndex: 12,
      iteration: 3,
    });
  });
});

describe("pipeline/gate.resolved", () => {
  const gate = { runId: "run-1", gateKey: "run-1:1:0", conversationId: "conv-1" };
  const parse = (data: object) => pipelineGateResolved.schema.safeParse(data);

  it("carries the waiter on a timeout and refuses one without it", () => {
    expect(parse({ ...gate, decision: "timeout_abort", waiter: 0 }).success).toBe(true);
    expect(parse({ ...gate, decision: "timeout_abort" }).success).toBe(false);
  });

  it("carries none on a tap", () => {
    expect(parse({ ...gate, decision: "approved" }).success).toBe(true);
  });
});

describe("pipeline/gate.pending bounds", () => {
  const base = {
    runId: "run-1",
    gateKey: "run-1:1:0",
    waiter: 0,
    conversationId: "conv-1",
    timeoutMs: 60_000,
    onTimeout: { kind: "abort" as const },
  };
  const accepts = (data: object) => pipelineGatePending.schema.safeParse(data).success;

  it("allows exactly the reminder count a definition allows", () => {
    const remind = (maxReminders: number) => ({
      ...base,
      onTimeout: { kind: "remind" as const, maxReminders, finalAction: "abort" as const },
    });
    expect(accepts(remind(MAX_GATE_REMINDERS))).toBe(true);
    expect(accepts(remind(MAX_GATE_REMINDERS + 1))).toBe(false);
  });
});

describe("conversation/boundary/resolved", () => {
  it("accepts exactly the reasons a hold resolves with", () => {
    expect(boundaryResolvedEvent.schema.shape.reason.options).toEqual([...boundaryResolvedReason]);
  });
});

describe("conversation/degraded", () => {
  const degraded = (reason: string) => ({
    conversationId: "c",
    runId: "handle-message:w",
    triggerInboundId: null,
    subtype: null,
    reason,
  });

  it("accepts each reason turn_iterations.degrade_reason stores, and no free text", () => {
    for (const reason of turnDegradeReason.enumValues) {
      expect(conversationDegraded.schema.safeParse(degraded(reason)).success).toBe(true);
    }
    expect(
      conversationDegraded.schema.safeParse(degraded("the model looped on a tool")).success,
    ).toBe(false);
  });
});

describe("coding/task/failed", () => {
  it("accepts exactly the reasons coding_tasks.failure_reason stores", () => {
    expect(codingTaskFailed.schema.shape.reason.options).toEqual([...CODING_TASK_FAILURE_REASONS]);
    expect(
      codingTaskFailed.schema.safeParse({ taskId: "t", reason: "verify_failed" }).success,
    ).toBe(true);
    expect(
      codingTaskFailed.schema.safeParse({
        taskId: "t",
        reason: "verify failed (exit 1)",
      }).success,
    ).toBe(false);
  });
});

describe("skills/deploy/outcome", () => {
  const deployed = {
    conversationId: "conv-1",
    skillId: "skill-1",
    deployId: "deploy-1",
    skillName: "briefing",
    riskTier: "notify",
    reasons: ["wasm_unhardened"],
    gitSha: "abc1234",
    priorGitSha: null,
    description: "A morning briefing.",
    effects: { declared: ["reads_memory"], detected: [] },
    hosts: ["api.example.com"],
    secrets: [{ name: "api_key", bound: true }],
    dependencies: ["httpx==0.27.0"],
    schedule: "0 9 * * *",
  };
  const rejected = {
    outcome: "rejected",
    conversationId: "conv-1",
    skillName: "",
    gitSha: "abc1234",
    errors: ["missing_skill_md: SKILL.md not found at branch tip"],
  };
  const parse = (data: unknown) => skillsDeployOutcome.schema.safeParse(data).success;

  it("accepts each outcome", () => {
    expect(parse({ outcome: "live", ...deployed })).toBe(true);
    expect(parse({ outcome: "pending_approval", ...deployed })).toBe(true);
    expect(parse({ outcome: "live", ...deployed, schedule: null, priorGitSha: null })).toBe(true);
    expect(parse(rejected)).toBe(true);
  });

  it("rejects a mixed outcome", () => {
    // A rejection carrying a deploy's fields, and a deploy missing its facts.
    expect(parse({ ...rejected, deployId: "deploy-1", facts: {} })).toBe(false);
    expect(parse({ ...rejected, outcome: "live" })).toBe(false);
    expect(parse({ ...deployed, outcome: "rejected", errors: [] })).toBe(false);
    expect(parse({ outcome: "no_op", ...deployed })).toBe(false);
  });

  it("names exactly the domain's effects and risk reasons", () => {
    const live = skillsDeployOutcome.schema.options[0];
    expect(live.shape.riskTier.options).toEqual([...skillRiskTier.enumValues]);
    expect(live.shape.reasons.element.options).toEqual([...SKILL_RISK_REASONS]);
    expect(live.shape.effects.shape.declared.element.options).toEqual([...SKILL_EFFECTS]);
    expect(live.shape.effects.shape.detected.element.options).toEqual([...SKILL_EFFECTS]);
  });
});
