import { describe, expect, it } from "vitest";
import { skillSpec } from "../../test/skill-drafts.js";
import { specPermissions, specPermissionsLength } from "./spec-permissions.js";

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
    expect(specPermissions(skillSpec().manifest, { proxied: true, stored: new Set() })).toEqual([
      "Runs in: the wasm tier",
      "Effects: none",
      "Hosts: none",
    ]);
  });

  it("names every host, secret, package, schedule and cost", () => {
    expect(specPermissions(FULL, { proxied: true, stored: new Set(["api_key"]) })).toEqual([
      "Runs in: the container tier",
      "Effects: sends_message",
      "Hosts: api.example.com",
      "Secrets: legacy_token (raw) [not stored yet], api_key (only to https://api.example.com/* while the egress proxy is on)",
      "Dependencies: httpx==0.27.0",
      "Schedule: 0 8 * * * — runs as whoever approves the result",
      "Cost per call: $0.01",
    ]);
  });

  it("tells what a container reaches and gets while the proxy is off", () => {
    expect(
      specPermissions(FULL, { proxied: false, stored: new Set(["api_key", "legacy_token"]) }),
    ).toEqual(
      expect.arrayContaining([
        "The egress proxy is off, so the skill's own code can reach any host",
        "Secrets: legacy_token (raw), api_key (raw)",
      ]),
    );
  });

  it("is measured at its longest, whatever the deployment is when the card is posted", () => {
    const lines = [true, false].map((proxied) =>
      specPermissions(FULL, { proxied, stored: new Set() }),
    );
    for (const each of lines) {
      expect(each.join("\n").length).toBeLessThanOrEqual(specPermissionsLength(FULL));
    }
  });
});
