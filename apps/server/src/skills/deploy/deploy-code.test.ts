import { expect, it } from "vitest";
import { deployCode, parseDeployCode } from "./deploy-code.js";

const ID = "019d0000-0000-7000-8000-000000000001";

const taps = (whole: boolean) =>
  [
    { action: "approve", pendingId: ID, whole },
    { action: "deny", pendingId: ID },
    { action: "disable", skillId: ID },
    { action: "rollback", deployId: ID },
  ] as const;

it.each(taps(true))("writes and reads $action", (tap) => {
  const code = deployCode(ID, tap.action);
  expect(parseDeployCode(code)).toEqual(tap);
  expect(Buffer.byteLength(code)).toBeLessThanOrEqual(64);
});

// Written out: the codes of release 4.2.0 and before, still under posted messages.
it.each(taps(false))("reads the older $action", (tap) => {
  expect(parseDeployCode(`skill:${ID}:${tap.action}`)).toEqual(tap);
});

it.each([
  "",
  "skill:",
  "skill::approve",
  "skill:not-a-uuid:approve",
  `skill:${"-".repeat(36)}:approve`,
  `skill:${ID}:enable`,
  `skill:${ID}:approve:extra`,
  `plan:${ID}:approve`,
])("%j is nobody's", (code) => {
  expect(parseDeployCode(code)).toBeNull();
});
