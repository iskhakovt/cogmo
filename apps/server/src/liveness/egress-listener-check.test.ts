import { describe, expect, it } from "vitest";
import type { EgressListenerState } from "../skills/egress/listener.js";
import { egressListenerCheck } from "./egress-listener-check.js";

/** A check over a state the test sets, down for too long past 100 s. */
function start(initial: EgressListenerState) {
  const world = { state: initial };
  const check = egressListenerCheck(() => world.state, { downAfterMs: 100_000 });
  return { check, world };
}

const FAILED: EgressListenerState = { kind: "failed", failure: "start_failed" };

describe("egressListenerCheck", () => {
  it("is the skills egress entry", () => {
    const { check } = start({ kind: "waiting" });
    expect([check.check, check.componentId]).toEqual(["skills:egress", "egress-listener"]);
  });

  it.each([{ kind: "listening" }, { kind: "stopped" }] as const)("passes while $kind", (state) => {
    expect(start(state).check.evaluate(0)).toEqual({ status: "pass", observedValue: 0 });
  });

  it("gives another holder time to let go, then warns", () => {
    const { check, world } = start({ kind: "waiting" });
    check.evaluate(0);
    expect(check.evaluate(99_000)).toEqual({ status: "pass", observedValue: 99 });
    world.state = { kind: "starting" };

    expect(check.evaluate(100_000)).toMatchObject({ status: "warn", reason: "stale" });
  });

  it("holds one failure through every retry, until the proxy listens", () => {
    const { check, world } = start(FAILED);
    const readings = [FAILED, { kind: "starting" } as const, FAILED].map((state, i) => {
      world.state = state;
      return check.evaluate(i * 1000);
    });
    expect(readings).toEqual(
      [0, 1, 2].map((observedValue) => ({
        status: "warn",
        reason: "failed",
        output: "failed: the skills egress proxy could not start",
        observedValue,
        detail: null,
      })),
    );

    world.state = { kind: "listening" };
    expect(check.evaluate(3_000).status).toBe("pass");
    world.state = { kind: "starting" };
    expect(check.evaluate(4_000)).toEqual({ status: "pass", observedValue: 0 });
  });
});
