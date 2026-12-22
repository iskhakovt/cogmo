import { describe, expect, it } from "vitest";
import { STAGE_ACTIVITY_OPTIONS, STAGE_LOCAL_ACTIVITY_OPTIONS } from "./stage-activity-options.js";

describe("the stage activities' options", () => {
  it("bound every activity's attempts, and heartbeat the two that call a provider", () => {
    const once = (startToCloseTimeout: string, maximumAttempts: number) => ({
      startToCloseTimeout,
      retry: { maximumAttempts },
    });
    expect(STAGE_ACTIVITY_OPTIONS).toEqual({
      parkStageAtGate: once("30s", 5),
      openStageTurn: once("30s", 5),
      takeStageEnding: once("30s", 5),
      prepareStageTurn: { ...once("10m", 3), heartbeatTimeout: "15s" },
      extractStageArtifact: { ...once("5m", 3), heartbeatTimeout: "15s" },
      advanceRun: once("30s", 5),
      failStageRun: once("30s", 5),
      notifyStageRun: once("30s", 3),
    });
    expect(STAGE_LOCAL_ACTIVITY_OPTIONS).toEqual({
      loadStageRun: once("5s", 3),
      readOriginTurn: once("5s", 3),
    });
  });
});
