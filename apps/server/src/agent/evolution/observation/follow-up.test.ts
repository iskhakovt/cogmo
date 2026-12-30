import { describe, expect, it } from "vitest";
import {
  decideFollowUp,
  type FollowUp,
  type FollowUpRun,
  followUpAfterFailure,
  followUpEvent,
  MAX_FOLLOW_UP_CHAIN,
  type PhaseStanding,
} from "./follow-up.js";

const RUN: FollowUpRun = {
  conversationId: "01900000-0000-7000-8000-000000000000",
  runId: "run-1",
  chain: 0,
};

const READ: PhaseStanding = {
  remaining: 0,
  progressed: true,
  stalled: false,
  failed: false,
  budgetResumesInSeconds: null,
};

const HALF_HOUR = 30 * 60;

describe("decideFollowUp", () => {
  it.each<{ name: string; phases: ReadonlyArray<Partial<PhaseStanding>>; followUp: FollowUp }>([
    {
      name: "asks for none once both phases are read",
      phases: [{}, {}],
      followUp: { kind: "none" },
    },
    {
      name: "reads on at once when a phase moved turns and has more",
      phases: [{}, { remaining: 3 }],
      followUp: { kind: "immediate" },
    },
    {
      name: "starts nothing for a phase that moved no turn",
      phases: [{}, { remaining: 3, progressed: false }],
      followUp: { kind: "none" },
    },
    {
      name: "waits after a phase failed, whatever the other left",
      phases: [{ remaining: 5 }, { remaining: 3, progressed: false, failed: true }],
      followUp: { kind: "delayed", delaySeconds: HALF_HOUR },
    },
    {
      name: "waits after a discovery that failed, which knows of no turn",
      phases: [{}, { progressed: false, failed: true }],
      followUp: { kind: "delayed", delaySeconds: HALF_HOUR },
    },
    {
      name: "waits for a turn to try again",
      phases: [{ remaining: 1, stalled: true }, {}],
      followUp: { kind: "delayed", delaySeconds: HALF_HOUR },
    },
    {
      name: "waits for the budget before anything else, as long as the later phase needs",
      phases: [
        { remaining: 5, progressed: false, budgetResumesInSeconds: 60 },
        { remaining: 5, progressed: false, failed: true, budgetResumesInSeconds: 90 },
      ],
      followUp: { kind: "daily_budget", delaySeconds: 90 },
    },
  ])("$name", ({ phases, followUp }) => {
    expect(
      decideFollowUp(
        RUN,
        phases.map((p) => ({ ...READ, ...p })),
      ),
    ).toEqual(followUp);
  });

  it("spreads the conversations waiting for one budget over half an hour", () => {
    const waiting = [{ ...READ, remaining: 1, budgetResumesInSeconds: 60 }];
    const delays = ["00000a", "000100"].map((end) => {
      const followUp = decideFollowUp(
        { ...RUN, conversationId: RUN.conversationId.slice(0, -6) + end },
        waiting,
      );
      return "delaySeconds" in followUp ? followUp.delaySeconds : null;
    });

    expect(delays).toEqual([70, 316]);
  });

  it.each<Partial<PhaseStanding>>([
    { remaining: 3 },
    { remaining: 3, failed: true },
    { remaining: 3, budgetResumesInSeconds: 60 },
  ])("stops the chain at its budget with %o", (phase) => {
    const phases = [{ ...READ, ...phase }];

    expect(decideFollowUp({ ...RUN, chain: MAX_FOLLOW_UP_CHAIN }, phases)).toEqual({
      kind: "chain_budget",
    });
    expect(decideFollowUp({ ...RUN, chain: MAX_FOLLOW_UP_CHAIN - 1 }, phases).kind).not.toBe(
      "chain_budget",
    );
  });

  it("reports no budget when the chain's last fire read the rest", () => {
    expect(decideFollowUp({ ...RUN, chain: MAX_FOLLOW_UP_CHAIN }, [READ])).toEqual({
      kind: "none",
    });
  });
});

describe("followUpAfterFailure", () => {
  it("waits, and stops at the chain's budget", () => {
    expect(followUpAfterFailure(RUN)).toEqual({ kind: "delayed", delaySeconds: HALF_HOUR });
    expect(followUpAfterFailure({ ...RUN, chain: MAX_FOLLOW_UP_CHAIN })).toEqual({
      kind: "chain_budget",
    });
  });
});

describe("followUpEvent", () => {
  it("sends the next link of the chain under the run's id", () => {
    expect(followUpEvent({ ...RUN, chain: 4 }, { kind: "immediate" })).toEqual({
      name: "observer/backlog",
      id: "observer-follow-up:run-1",
      data: { conversationId: RUN.conversationId, chain: 5 },
    });
  });

  it.each(["delayed", "daily_budget"] as const)("sends a %s one to its timer", (kind) => {
    expect(followUpEvent(RUN, { kind, delaySeconds: 60 })).toEqual({
      name: "observer/backlog-delayed",
      id: "observer-follow-up-delay:run-1",
      data: { conversationId: RUN.conversationId, chain: 1, runId: "run-1", delaySeconds: 60 },
    });
  });

  it.each(["none", "chain_budget"] as const)("sends nothing for %s", (kind) => {
    expect(followUpEvent(RUN, { kind })).toBeNull();
  });
});
