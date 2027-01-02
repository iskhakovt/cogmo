import { describe, expect, it } from "vitest";
import { deployFactsFixture } from "../../test/skills-fixtures.js";
import { deployQuestion } from "./deploy-card.js";
import type { DeployOutcome } from "./load-deploy-outcome.js";

const DEPLOY_ID = "019d0000-0000-7000-8000-000000000001";
const SKILL_ID = "019d0000-0000-7000-8000-0000000000ab";

/** A first deploy of `briefing` declaring nothing beyond its description, or with `facts`. */
function deployed(
  status: DeployOutcome["status"],
  facts: Partial<DeployOutcome["facts"]> = {},
): DeployOutcome {
  return {
    status,
    skillId: SKILL_ID,
    deployId: DEPLOY_ID,
    skillName: "briefing",
    riskTier: status === "live" ? "notify" : "approve",
    gitSha: "def5678def5678def5678",
    facts: deployFactsFixture({ description: "Posts the morning briefing.", ...facts }),
  };
}

/** Every fact a deploy can carry. */
const FULL_FACTS = {
  reasons: ["acting_effect", "secrets_with_network"],
  effects: { declared: ["sends_message"], detected: ["reads_memory"] },
  hosts: ["api.example.com", "*.cdn.example.com"],
  secrets: [
    { name: "api_key", boundTo: "https://api.example.com/*" },
    { name: "legacy_token", boundTo: null },
  ],
  dependencies: ["httpx==0.27.0"],
  schedule: "0 9 * * *",
} satisfies Partial<DeployOutcome["facts"]>;

const textOf = (outcome: DeployOutcome) => deployQuestion(outcome).text;

describe("the message text", () => {
  it("live, first deploy: headline, description and every fact", () => {
    expect(textOf(deployed("live", FULL_FACTS))).toBe(
      [
        "✅ Skill briefing is live",
        "Posts the morning briefing.",
        "",
        "Why notify: an acting effect (write, send, delete, financial or subprocess); a secret together with network access",
        "Effects: declared sends_message; detected reads_memory",
        "Hosts: api.example.com, *.cdn.example.com",
        "Secrets: api_key (only to https://api.example.com/* while the egress proxy is on), legacy_token (raw)",
        "Dependencies: httpx==0.27.0",
        "Schedule: 0 9 * * * — deployed to run as whoever registered it",
      ].join("\n"),
    );
  });

  it("live once approved: the schedule runs as the approver", () => {
    const approved = { ...deployed("live", FULL_FACTS), riskTier: "approve" as const };
    expect(textOf(approved)).toContain(
      "Schedule: 0 9 * * * — deployed to run as whoever approved it",
    );
  });

  it("live, update: names both shas", () => {
    const text = textOf(deployed("live", { priorGitSha: "abc1234abc1234" }));
    expect(text.split("\n")[0]).toBe("✅ Skill briefing updated abc1234 → def5678");
  });

  it("live, re-register of the live sha: reads as live, not as an update", () => {
    const text = textOf(deployed("live", { priorGitSha: "def5678def5678def5678" }));
    expect(text.split("\n")[0]).toBe("✅ Skill briefing is live");
  });

  it("live with nothing declared: leaves the empty sections out", () => {
    expect(textOf(deployed("live"))).toBe(
      ["✅ Skill briefing is live", "Posts the morning briefing.", "", "Effects: none"].join("\n"),
    );
  });

  it("live: an effect only one side has reads none on the other", () => {
    const text = textOf(
      deployed("live", { effects: { declared: [], detected: ["reads_memory"] } }),
    );
    expect(text).toContain("Effects: declared none; detected reads_memory");
  });

  it("pending: headline, facts, commit and what each button does", () => {
    expect(textOf(deployed("pending_approval", { ...FULL_FACTS, priorGitSha: "abc1234ff" }))).toBe(
      [
        "🛡️ Skill deploy awaiting approval: briefing",
        "Posts the morning briefing.",
        "",
        "Why approve: an acting effect (write, send, delete, financial or subprocess); a secret together with network access",
        "Effects: declared sends_message; detected reads_memory",
        "Hosts: api.example.com, *.cdn.example.com",
        "Secrets: api_key (only to https://api.example.com/* while the egress proxy is on), legacy_token (raw)",
        "Dependencies: httpx==0.27.0",
        "Schedule: 0 9 * * * — runs as whoever approves it",
        "Commit: def5678, replacing abc1234",
        "",
        "Approve puts it live. Deny turns this version down.",
      ].join("\n"),
    );
  });

  it("pending, first deploy: the commit alone", () => {
    expect(textOf(deployed("pending_approval"))).toContain("\nCommit: def5678\n");
  });
});

describe("the buttons", () => {
  const DISABLE = { label: "🚫 Disable", code: `skill2:${SKILL_ID}:disable` };

  it("live: Disable, keyed by the skill", () => {
    expect(deployQuestion(deployed("live")).buttons).toEqual([DISABLE]);
  });

  it("live edit: adds Roll back, keyed by the deploy", () => {
    expect(deployQuestion(deployed("live", { priorGitSha: "abc1234abc1234" })).buttons).toEqual([
      DISABLE,
      { label: "↩️ Roll back", code: `skill2:${DEPLOY_ID}:rollback` },
    ]);
  });

  it("live at the version it replaced: Disable alone", () => {
    const same = deployed("live", { priorGitSha: "def5678def5678def5678" });
    expect(deployQuestion(same).buttons).toEqual([DISABLE]);
  });

  it("pending: Approve and Deny, keyed by the deploy", () => {
    expect(deployQuestion(deployed("pending_approval")).buttons).toEqual([
      { label: "✅ Approve", code: `skill2:${DEPLOY_ID}:approve` },
      { label: "❌ Deny", code: `skill2:${DEPLOY_ID}:deny` },
    ]);
  });

  it("names every permission beside Approve, however many there are", () => {
    const hosts = Array.from({ length: 60 }, (_, i) => `${"h".repeat(200)}${i}.test`);
    const { text, buttons } = deployQuestion(deployed("pending_approval", { hosts }));
    expect(buttons).toHaveLength(2);
    expect(text).toContain(`Hosts: ${hosts.join(", ")}\n`);
  });
});
