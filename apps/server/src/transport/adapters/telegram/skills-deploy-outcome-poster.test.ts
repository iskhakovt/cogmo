import { GrammyError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSkillsDeployCallback } from "../../../skills/skills-keyboard.js";
import { expectDefined } from "../../../test/assertions.js";
import { deployFactsFixture } from "../../../test/skills-fixtures.js";
import { captureLogLines } from "../../../test/telegram/harness.js";
import type { ChannelAction } from "../../types.js";
import { postSkillDeployOutcome, showsDeployWhole } from "./skills-deploy-outcome-poster.js";

type PostSkillDeployOutcome = Extract<ChannelAction, { kind: "post_skill_deploy_outcome" }>;
type Outcome = PostSkillDeployOutcome["outcome"];
type Deployed = Extract<Outcome, { status: "live" | "pending_approval" }>;
type Rejected = Extract<Outcome, { status: "rejected" }>;

const DEPLOY_ID = "019d0000-0000-7000-8000-000000000001";
const SKILL_ID = "019d0000-0000-7000-8000-0000000000ab";
const TASK_ID = "019d0000-0000-7000-8000-0000000000aa";

/** A first deploy of `briefing` declaring nothing beyond its description, or with `facts`. */
function deployed(status: Deployed["status"], facts: Partial<Deployed["facts"]> = {}): Deployed {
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

function rejected(overrides: Partial<Omit<Rejected, "status">>): Rejected {
  return {
    status: "rejected",
    taskId: TASK_ID,
    skillName: "briefing",
    gitSha: "def5678def5678",
    errors: ["bad"],
    ...overrides,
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
} satisfies Partial<Deployed["facts"]>;

/** Post `outcome` to chat 42 and return the one send. */
async function posted(outcome: Outcome) {
  const sendMessage = vi.fn<Parameters<typeof postSkillDeployOutcome>[0]["sendMessage"]>();
  expect(
    await postSkillDeployOutcome({
      action: { kind: "post_skill_deploy_outcome", platformAddress: "42", outcome },
      sendMessage,
    }),
  ).toBe("posted");
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const [chatId, text, opts] = expectDefined(sendMessage.mock.calls[0], "the send");
  expect(chatId).toBe(42);
  return { text, opts };
}

async function textOf(outcome: Outcome): Promise<string> {
  return (await posted(outcome)).text;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the message text", () => {
  it("live, first deploy: headline, description and every fact", async () => {
    expect(await textOf(deployed("live", FULL_FACTS))).toBe(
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

  it("live once approved: the schedule runs as the approver", async () => {
    const approved = { ...deployed("live", FULL_FACTS), riskTier: "approve" as const };
    expect(await textOf(approved)).toContain(
      "Schedule: 0 9 * * * — deployed to run as whoever approved it",
    );
  });

  it("live, update: names both shas", async () => {
    const text = await textOf(deployed("live", { priorGitSha: "abc1234abc1234" }));
    expect(text.split("\n")[0]).toBe("✅ Skill briefing updated abc1234 → def5678");
  });

  it("live, re-register of the live sha: reads as live, not as an update", async () => {
    const text = await textOf(deployed("live", { priorGitSha: "def5678def5678def5678" }));
    expect(text.split("\n")[0]).toBe("✅ Skill briefing is live");
  });

  it("live with nothing declared: leaves the empty sections out", async () => {
    expect(await textOf(deployed("live"))).toBe(
      ["✅ Skill briefing is live", "Posts the morning briefing.", "", "Effects: none"].join("\n"),
    );
  });

  it("live: an effect only one side has reads none on the other", async () => {
    const text = await textOf(
      deployed("live", { effects: { declared: [], detected: ["reads_memory"] } }),
    );
    expect(text).toContain("Effects: declared none; detected reads_memory");
  });

  it("pending: headline, facts, commit and what each button does", async () => {
    expect(
      await textOf(deployed("pending_approval", { ...FULL_FACTS, priorGitSha: "abc1234ff" })),
    ).toBe(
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

  it("pending, first deploy: the commit alone", async () => {
    expect(await textOf(deployed("pending_approval"))).toContain("\nCommit: def5678\n");
  });

  it("rejected: the skill's name and each error on its own line", async () => {
    expect(
      await textOf(
        rejected({
          skillName: "briefing",
          errors: ['inputs.type: expected literal "object"', "undeclared effect: sends_message"],
        }),
      ),
    ).toBe(
      [
        "❌ Skill register rejected: briefing",
        'inputs.type: expected literal "object"',
        "undeclared effect: sends_message",
      ].join("\n"),
    );
  });

  it("rejected before the manifest was read: the branch's sha stands in for the name", async () => {
    const text = await textOf(
      rejected({
        skillName: "",
        errors: ["missing_skill_md: SKILL.md not found at branch tip"],
      }),
    );
    expect(text.split("\n")[0]).toBe("❌ Skill register rejected: def5678");
  });

  it("rejected with no sha either: says the branch is unknown", async () => {
    const text = await textOf(
      rejected({ skillName: "", gitSha: "", errors: ["branch_not_found: skill/x"] }),
    );
    expect(text.split("\n")[0]).toBe("❌ Skill register rejected: unknown branch");
  });
});

describe("the buttons", () => {
  /** Each button's label, and what a tap on it asks for. */
  async function buttonsOf(outcome: Outcome) {
    const { opts } = await posted(outcome);
    return opts.reply_markup?.inline_keyboard.map((row) =>
      row.map(({ text, callback_data }) => [text, parseSkillsDeployCallback(callback_data)]),
    );
  }

  it("live: Disable, keyed by the skill", async () => {
    expect(await buttonsOf(deployed("live"))).toEqual([
      [["🚫 Disable", { action: "disable", skillId: SKILL_ID }]],
    ]);
  });

  it("live edit: adds Roll back, keyed by the deploy", async () => {
    expect(await buttonsOf(deployed("live", { priorGitSha: "abc1234abc1234" }))).toEqual([
      [
        ["🚫 Disable", { action: "disable", skillId: SKILL_ID }],
        ["↩️ Roll back", { action: "rollback", deployId: DEPLOY_ID }],
      ],
    ]);
  });

  it("live at the version it replaced: Disable alone", async () => {
    expect(await buttonsOf(deployed("live", { priorGitSha: "def5678def5678def5678" }))).toEqual([
      [["🚫 Disable", { action: "disable", skillId: SKILL_ID }]],
    ]);
  });

  it("pending: Approve and Deny, keyed by the deploy", async () => {
    expect(await buttonsOf(deployed("pending_approval"))).toEqual([
      [
        ["✅ Approve", { action: "approve", pendingId: DEPLOY_ID }],
        ["❌ Deny", { action: "deny", pendingId: DEPLOY_ID }],
      ],
    ]);
  });

  it("pending, too long to show in full: none, and how to approve it", async () => {
    const hosts = Array.from({ length: 30 }, (_, i) => `${"h".repeat(200)}${i}.test`);

    const { text, opts } = await posted(deployed("pending_approval", { hosts }));

    expect(opts).toEqual({});
    expect(text.length).toBeLessThanOrEqual(4_096);
    expect(text.split("\n")[0]).toContain(`cogmo skills approve ${DEPLOY_ID}`);
  });

  it("pending: offered up to the cap and no further, as the approval's own check says", async () => {
    const room = 4_096 - (await textOf(deployed("pending_approval", { description: "" }))).length;
    const fits = deployed("pending_approval", { description: "d".repeat(room) });
    const over = deployed("pending_approval", { description: "d".repeat(room + 1) });

    expect([showsDeployWhole(fits), await buttonsOf(fits)]).toEqual([true, expect.anything()]);
    expect(showsDeployWhole(over)).toBe(false);
    expect((await posted(over)).opts).toEqual({});
  });

  it("live, too long to show in full: Disable all the same", async () => {
    const hosts = Array.from({ length: 30 }, (_, i) => `${"h".repeat(200)}${i}.test`);

    expect(await buttonsOf(deployed("live", { hosts }))).toHaveLength(1);
  });

  it("rejected: none", async () => {
    expect((await posted(rejected({}))).opts).toEqual({});
  });
});

describe("a refused send", () => {
  it.each([
    [
      "a deploy",
      { ...deployed("live", { description: "PLANTED-FACT" }), skillName: "PLANTED-NAME" },
      { status: "live", deployId: DEPLOY_ID },
    ],
    [
      "a rejection",
      rejected({ skillName: "PLANTED-NAME", errors: ["PLANTED-ERROR"] }),
      { status: "rejected", taskId: TASK_ID },
    ],
  ] satisfies Array<[string, Outcome, object]>)(
    "of %s is post_failed, logged by name, code and ids but no text",
    async (_label, outcome, ids) => {
      const lines = captureLogLines();

      const result = await postSkillDeployOutcome({
        action: { kind: "post_skill_deploy_outcome", platformAddress: "42", outcome },
        sendMessage: async (chatId, text) => {
          throw new GrammyError(
            "Call to 'sendMessage' failed!",
            { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
            "sendMessage",
            { chat_id: chatId, text },
          );
        },
      });

      expect(result).toBe("post_failed");
      expect(lines).toHaveLength(1);
      const line = expectDefined(lines[0], "the log line");
      expect(JSON.parse(line)).toMatchObject({ err: { name: "GrammyError", code: 403 }, ...ids });
      expect(line).not.toContain("PLANTED");
    },
  );
});
