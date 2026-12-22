import { describe, expect, it } from "vitest";
import {
  buildCodingTaskCliDoneEvent,
  buildCodingTaskPlanApprovedEvent,
  buildCodingTaskPresubmitRefusedEvent,
} from "../../temporal/events.js";
import { createRegistry } from "../../temporal/flow/define.js";
import { expectDefined } from "../../test/assertions.js";
import { codingTaskFunctions } from "./task-functions.js";

function fn(id: string) {
  return expectDefined(
    codingTaskFunctions().find((f) => f.id === id),
    id,
  );
}

describe("codingTaskFunctions", () => {
  it("runs both execute triggers on one lane per task, one pass at a time", () => {
    const execute = fn("coding-task-execute");
    const fix = fn("coding-task-execute-fix");

    expect(execute).toMatchObject({
      trigger: "coding/task/plan-approved",
      workflowType: "codingExecuteWorkflow",
      lane: { scope: "coding-task-execute", limit: 1 },
    });
    expect(fix).toMatchObject({
      trigger: "coding/task/presubmit-refused",
      workflowType: "codingExecuteWorkflow",
      lane: { scope: "coding-task-execute", limit: 1 },
    });
    const approved = buildCodingTaskPlanApprovedEvent({ taskId: "t-1", approvedAt: "x" });
    const refused = buildCodingTaskPresubmitRefusedEvent({ taskId: "t-1", fixPass: 1 });
    expect(expectDefined(execute.lane?.key, "execute's key")(approved)).toBe("t-1");
    expect(expectDefined(fix.lane?.key, "fix's key")(refused)).toBe("t-1");
    expect(() => createRegistry(codingTaskFunctions())).not.toThrow();
  });

  it("runs verify on a lane of its own per task, one pass at a time", () => {
    const verify = fn("coding-task-verify");

    expect(verify).toMatchObject({
      trigger: "coding/task/cli-done",
      workflowType: "codingVerifyWorkflow",
      lane: { scope: "coding-task-verify", limit: 1 },
    });
    const done = buildCodingTaskCliDoneEvent({ taskId: "t-1", fixPass: 2 });
    expect(expectDefined(verify.lane?.key, "verify's key")(done)).toBe("t-1");
  });
});
