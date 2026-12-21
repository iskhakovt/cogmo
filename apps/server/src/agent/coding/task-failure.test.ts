import { describe, expect, it } from "vitest";
import { describeTaskFailure, maskTaskFailure } from "./task-failure.js";
import type { TaskFailure } from "./types.js";

const PAT = `ghp_${"c3".repeat(18)}`;
const DETAIL = `fatal: unable to access 'ssh://git:${PAT}@github.com/o/r.git/'\nMY_TOKEN_${PAT}`;
const MASKED =
  "fatal: unable to access 'ssh://REDACTED@github.com/o/r.git/'\nMY_TOKEN_ghp_REDACTED";
const FAILURE: TaskFailure = { reason: "push_failed", detail: DETAIL };
const MASKED_FAILURE: TaskFailure = { reason: "push_failed", detail: MASKED };

describe("task failures", () => {
  it("maskTaskFailure masks the detail and keeps the reason", () => {
    expect(maskTaskFailure(FAILURE)).toEqual(MASKED_FAILURE);
  });

  it("describeTaskFailure labels the reason and appends the detail when there is one", () => {
    expect(describeTaskFailure({ reason: "verify_failed", detail: "exit 1\n\nFAIL" })).toBe(
      "Verify failed: exit 1\n\nFAIL",
    );
    expect(describeTaskFailure({ reason: "user_cancelled", detail: "" })).toBe(
      "Cancelled by the user",
    );
  });
});
