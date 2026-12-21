import { describe, expect, it } from "vitest";
import {
  TOOL_CALL_OPTIONS,
  TURN_ACTIVITY_OPTIONS,
  TURN_HEARTBEAT_TIMEOUT,
  TURN_LOCAL_ACTIVITY_OPTIONS,
} from "./activity-options.js";

describe("the turn activities' options", () => {
  const all = [
    ...Object.values(TURN_ACTIVITY_OPTIONS),
    ...Object.values(TOOL_CALL_OPTIONS),
    ...Object.values(TURN_LOCAL_ACTIVITY_OPTIONS),
  ];

  it("bound every activity's attempts and its time", () => {
    for (const options of all) {
      expect(options.startToCloseTimeout).toBeDefined();
      expect(options.retry.maximumAttempts).toBeGreaterThanOrEqual(1);
    }
  });

  it("heartbeat the long activities under the shared timeout, at the rule's floor or above", () => {
    const heartbeating = [
      TURN_ACTIVITY_OPTIONS.prepareTurn,
      TURN_ACTIVITY_OPTIONS.llmIteration,
      TURN_ACTIVITY_OPTIONS.degradedReply,
      ...Object.values(TOOL_CALL_OPTIONS),
    ];

    for (const options of heartbeating)
      expect(options.heartbeatTimeout).toBe(TURN_HEARTBEAT_TIMEOUT);
    expect(Number.parseInt(TURN_HEARTBEAT_TIMEOUT, 10)).toBeGreaterThanOrEqual(15);
    expect(TURN_HEARTBEAT_TIMEOUT.endsWith("s")).toBe(true);
  });

  it("run a once call one attempt, and the exit's write without limit", () => {
    expect(TOOL_CALL_OPTIONS.once.retry.maximumAttempts).toBe(1);
    expect(TOOL_CALL_OPTIONS.safe.retry.maximumAttempts).toBe(3);
    expect(TOOL_CALL_OPTIONS.in_settle.retry.maximumAttempts).toBe(3);
    expect(TURN_ACTIVITY_OPTIONS.failTurnAndArm.retry.maximumAttempts).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});
