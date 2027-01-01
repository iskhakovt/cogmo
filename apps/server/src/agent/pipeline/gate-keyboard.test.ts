import { describe, expect, it } from "vitest";
import {
  encodePipelineGateCallback,
  gateButtons,
  gateToken,
  namesCurrentGate,
  parsePipelineGateCallback,
} from "./gate-keyboard.js";

const RUN_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const GATE_KEY = `${RUN_ID}:1:0`;
const TOKEN = gateToken(GATE_KEY);
/** The run as it stands on its plan gate. */
const AT_PLAN_GATE = { id: RUN_ID, currentStage: "plan-gate", stageIndex: 1, iteration: 0 };

describe("gateToken", () => {
  it("is 8 hex chars, stable per gate, and distinct across gates of one run", () => {
    expect(TOKEN).toMatch(/^[0-9a-f]{8}$/);
    expect(gateToken(GATE_KEY)).toBe(TOKEN);
    expect(gateToken(`${RUN_ID}:3:0`)).not.toBe(TOKEN);
    expect(gateToken(`${RUN_ID}:1:1`)).not.toBe(TOKEN);
  });
});

describe("namesCurrentGate", () => {
  const button = (form: "index" | "slug", gateKey: string) => ({ form, token: gateToken(gateKey) });

  it("accepts the current gate's token in the button's own form", () => {
    expect(namesCurrentGate(button("index", GATE_KEY), AT_PLAN_GATE)).toBe(true);
    expect(namesCurrentGate(button("slug", `${RUN_ID}:plan-gate:0`), AT_PLAN_GATE)).toBe(true);
  });

  it("refuses the current gate's token under the other form", () => {
    expect(namesCurrentGate(button("slug", GATE_KEY), AT_PLAN_GATE)).toBe(false);
    expect(namesCurrentGate(button("index", `${RUN_ID}:plan-gate:0`), AT_PLAN_GATE)).toBe(false);
  });

  it("refuses an earlier gate's slug-form button though its stage is named for the current index", () => {
    // The gate at index 0 is named "1"; the run is parked at index 1.
    const earlier = button("slug", `${RUN_ID}:1:0`);
    expect(namesCurrentGate(earlier, AT_PLAN_GATE)).toBe(false);
  });

  it("accepts either form where a stage's name is its own index", () => {
    const run = { ...AT_PLAN_GATE, currentStage: "1" };
    expect(namesCurrentGate(button("slug", GATE_KEY), run)).toBe(true);
    expect(namesCurrentGate(button("index", GATE_KEY), run)).toBe(true);
  });
});

describe("a gate's buttons", () => {
  it("builds Approve / Cancel buttons carrying the run id and the gate's token", () => {
    expect(gateButtons(RUN_ID, GATE_KEY)).toEqual([
      { label: "✅ Approve", code: `pipe3:${RUN_ID}:approve:${TOKEN}` },
      { label: "❌ Cancel run", code: `pipe3:${RUN_ID}:cancel:${TOKEN}` },
    ]);
  });

  it("stays within Telegram's 64-byte callback_data limit", () => {
    for (const action of ["approve", "cancel"] as const) {
      expect(
        Buffer.byteLength(encodePipelineGateCallback(RUN_ID, action, TOKEN)),
      ).toBeLessThanOrEqual(64);
    }
  });

  it("round-trips both actions with the token", () => {
    for (const action of ["approve", "cancel"] as const) {
      expect(parsePipelineGateCallback(encodePipelineGateCallback(RUN_ID, action, TOKEN))).toEqual({
        form: "index",
        whole: true,
        runId: RUN_ID,
        action,
        token: TOKEN,
      });
    }
  });

  it.each([
    ["pipe2", "index"],
    ["pipe", "slug"],
  ])("parses an older %s: button as its own form, under a text that may be cut", (prefix, form) => {
    expect(parsePipelineGateCallback(`${prefix}:${RUN_ID}:cancel:${TOKEN}`)).toEqual({
      form,
      whole: false,
      runId: RUN_ID,
      action: "cancel",
      token: TOKEN,
    });
  });

  it.each([
    ["an unknown form", `pipe4:${RUN_ID}:approve:${TOKEN}`],
    ["a revise action", `pipe:${RUN_ID}:revise:${TOKEN}`],
    ["a non-uuid run id", `pipe:not-a-uuid:approve:${TOKEN}`],
    ["the coding plan prefix", `plan:${RUN_ID}:approve`],
    ["a missing token", `pipe:${RUN_ID}:approve`],
    ["a malformed token", `pipe:${RUN_ID}:approve:XYZ12345`],
    ["trailing data", `pipe:${RUN_ID}:approve:${TOKEN}:extra`],
  ])("rejects %s", (_label, data) => {
    expect(parsePipelineGateCallback(data)).toBeNull();
  });
});
