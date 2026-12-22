import { ApplicationFailure } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import type { FailureReason } from "../../temporal/flow/types.js";
import { createTurnReportActivities, reportTurnFailure } from "./report-turn-failure.js";
import type {
  ConversationNotFound,
  FailTurnAndArmArgs,
  FailTurnVerdict,
  ReportTurnFailureArgs,
} from "./turn-activities.js";

const CONVERSATION_ID = "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9e";
const TURN_ID = "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9d";
const JOB_ID = "handle-message:turn-wake-01936f3e";

const ARMED: FailTurnVerdict = {
  kind: "armed",
  turnId: TURN_ID,
  lastErroredAt: "2026-12-21T10:00:00.000Z",
  cooldownSeconds: 30,
  consecutiveFailures: 1,
  causeClass: "bug",
};

function fakeFail(result: Result<FailTurnVerdict, ConversationNotFound>) {
  return vi
    .fn<(args: FailTurnAndArmArgs) => Promise<Result<FailTurnVerdict, ConversationNotFound>>>()
    .mockResolvedValue(result);
}

function args(reason: FailureReason, failureType: string | null): ReportTurnFailureArgs {
  return { conversationId: CONVERSATION_ID, jobId: JOB_ID, reason, failureType };
}

/** Every field every log line carried, as one string. */
function logged(...spies: ReadonlyArray<ReturnType<typeof vi.spyOn>>): string {
  return JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reportTurnFailure", () => {
  it.each([
    ["failed", "auth", "auth"],
    ["failed", "provider_unavailable", "provider_unavailable"],
    ["timed_out", null, "internal"],
    ["lane_error", null, "internal"],
    ["failed", "TypeError", "internal"],
    ["cancelled", "auth", "cancelled"],
    ["terminated", null, "terminated"],
  ] as const)(
    "fails a %s job of type %j with %s on the job's key under the report's write key",
    async (reason, type, kind) => {
      const failTurnAndArm = fakeFail(ok(ARMED));

      const result = await reportTurnFailure({ failTurnAndArm }, args(reason, type));

      expect(result).toEqual(ok(ARMED));
      expect(failTurnAndArm).toHaveBeenCalledExactlyOnceWith({
        conversationId: CONVERSATION_ID,
        executionKey: JOB_ID,
        kind,
        writeKey: `failed:${JOB_ID}`,
      });
    },
  );

  it.each<FailTurnVerdict>([
    ARMED,
    { kind: "failed", turnId: TURN_ID, stageRun: null },
    { kind: "no_turn" },
    { kind: "settled", turnId: TURN_ID, status: "completed" },
    { kind: "superseded" },
  ])("returns Fail's $kind verdict unchanged", async (verdict) => {
    const result = await reportTurnFailure(
      { failTurnAndArm: fakeFail(ok(verdict)) },
      args("terminated", null),
    );
    expect(result).toEqual(ok(verdict));
  });

  it("returns a deleted conversation as its error", async () => {
    const result = await reportTurnFailure(
      { failTurnAndArm: fakeFail(err({ kind: "conversation_not_found" })) },
      args("failed", null),
    );
    expect(result).toEqual(err({ kind: "conversation_not_found" }));
  });

  it("logs a settled turn by its ids and status", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    await reportTurnFailure(
      { failTurnAndArm: fakeFail(ok({ kind: "settled", turnId: TURN_ID, status: "failed" })) },
      args("terminated", null),
    );

    expect(info).toHaveBeenCalledExactlyOnceWith(
      {
        conversationId: CONVERSATION_ID,
        jobId: JOB_ID,
        reason: "terminated",
        kind: "terminated",
        turnId: TURN_ID,
        status: "failed",
        verdict: "settled",
      },
      expect.any(String),
    );
  });

  it("logs ids and kinds only, never the failure's type", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const type = "the user's address is 1 Main St";

    for (const verdict of [ARMED, { kind: "no_turn" } as const, { kind: "superseded" } as const]) {
      await reportTurnFailure({ failTurnAndArm: fakeFail(ok(verdict)) }, args("failed", type));
    }
    await reportTurnFailure(
      { failTurnAndArm: fakeFail(err({ kind: "conversation_not_found" })) },
      args("failed", type),
    );

    expect(info.mock.calls.length + warn.mock.calls.length).toBe(4);
    expect(logged(info, warn)).not.toContain("Main St");
  });
});

describe("createTurnReportActivities", () => {
  it("returns Fail's verdict as an outcome", async () => {
    const { reportTurnFailure: activity } = createTurnReportActivities({
      failTurnAndArm: fakeFail(ok({ kind: "failed", turnId: TURN_ID, stageRun: null })),
    });
    await expect(activity(args("terminated", null))).resolves.toEqual({
      ok: true,
      value: { kind: "failed", turnId: TURN_ID, stageRun: null },
    });
  });

  it("returns a deleted conversation as an outcome, not a failure", async () => {
    const { reportTurnFailure: activity } = createTurnReportActivities({
      failTurnAndArm: fakeFail(err({ kind: "conversation_not_found" })),
    });
    await expect(activity(args("failed", null))).resolves.toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
  });

  it("passes a throw out of Fail through untyped, for the retry", async () => {
    const failTurnAndArm = vi
      .fn<(args: FailTurnAndArmArgs) => Promise<Result<FailTurnVerdict, ConversationNotFound>>>()
      .mockRejectedValue(new Error("connection refused"));
    const { reportTurnFailure: activity } = createTurnReportActivities({ failTurnAndArm });
    const thrown = await activity(args("failed", null)).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(ApplicationFailure);
  });
});
