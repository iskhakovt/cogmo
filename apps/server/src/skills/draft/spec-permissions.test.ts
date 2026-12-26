import { describe, expect, it } from "vitest";
import { skillSpec } from "../../test/skill-drafts.js";
import { specPermissions } from "./spec-permissions.js";

const FULL = skillSpec({
  tier: "container",
  effects: ["sends_message"],
  network: { allow: ["api.example.com"] },
  secrets: [
    "legacy_token",
    {
      name: "api_key",
      binding: {
        destination: "https://api.example.com/*",
        location: "header",
        header: "X-Key: {{value}}",
      },
    },
  ],
  dependencies: ["httpx==0.27.0"],
  schedule: "0 8 * * *",
  cost_per_call_usd: 0.01,
}).manifest;

describe("specPermissions", () => {
  it("says of a skill that touches nothing that it touches nothing", () => {
    expect(specPermissions(skillSpec().manifest, true)).toEqual([
      "Runs in: the wasm tier",
      "Effects: none",
      "Hosts: none, no network",
    ]);
  });

  it("names every host, secret, package, schedule and cost", () => {
    expect(specPermissions(FULL, true)).toEqual([
      "Runs in: the container tier",
      "Effects: sends_message",
      "Hosts: api.example.com",
      "Secrets: legacy_token (raw), api_key (only to https://api.example.com/* while the egress proxy is on)",
      "Dependencies: httpx==0.27.0",
      "Schedule: 0 8 * * * — runs as whoever approves the result",
      "Cost per call: $0.01",
    ]);
  });

  it("shows a bound secret as raw while nothing fills it in", () => {
    expect(specPermissions(FULL, false)).toContain("Secrets: legacy_token (raw), api_key (raw)");
  });
});
