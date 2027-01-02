import type { McpServerSummary, Profile, SkillListEntry } from "@cogmo/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

vi.mock("../orpc.js", () => ({
  api: {
    profiles: { list: vi.fn() },
    models: { list: vi.fn() },
    mcp: { listServers: vi.fn() },
    skills: { list: vi.fn() },
    questions: { waiting: vi.fn(), answer: vi.fn() },
  },
}));

import { api } from "../orpc.js";
import { AgentScreen } from "./AgentScreen.js";

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "p1",
    userId: "u1",
    name: "Default",
    basePrompt: "",
    model: "claude-opus-4-8",
    summarizationModel: null,
    extractionModel: null,
    autoRecall: "heuristic",
    voiceMode: "auto",
    toolSet: ["web", "memory"],
    memoryScope: null,
    profileClass: null,
    streamChunkChars: 80,
    streamEdits: false,
    codingAutoapproveMode: "off",
    private: false,
    ...overrides,
  };
}

function makeServer(overrides: Partial<McpServerSummary> = {}): McpServerSummary {
  return {
    id: "m1",
    name: "filesystem",
    transport: "stdio",
    enabled: true,
    approvalStatus: "approved",
    toolCount: 5,
    approvedToolCount: 3,
    lastConnectedAt: new Date("2026-05-01T10:00:00Z"),
    lastError: null,
    createdAt: new Date("2026-04-01T10:00:00Z"),
    ...overrides,
  };
}

function makeSkill(overrides: Partial<SkillListEntry> = {}): SkillListEntry {
  return {
    name: "summarize",
    tier: "wasm",
    riskTier: "auto",
    disabled: false,
    gitSha: "abcdef1234567890",
    pendingDeploy: null,
    ...overrides,
  };
}

describe("AgentScreen", () => {
  beforeEach(() => {
    vi.mocked(api.profiles.list).mockResolvedValue([]);
    vi.mocked(api.models.list).mockResolvedValue([]);
    vi.mocked(api.mcp.listServers).mockResolvedValue([]);
    vi.mocked(api.skills.list).mockResolvedValue([]);
    vi.mocked(api.questions.waiting).mockResolvedValue([]);
  });

  it("shows what waits for the installation's owner, and sends the answer", async () => {
    const deploy = {
      text: "Skill deploy awaiting approval: echo",
      buttons: [{ label: "✅ Approve", code: "skill2:d-1:approve" }],
    };
    vi.mocked(api.questions.waiting).mockResolvedValue([deploy]);
    vi.mocked(api.questions.answer).mockResolvedValue({
      toast: "Approved",
      question: { kind: "replace", text: "✅ Approved: 'echo' is now live (abc1234)." },
    });
    const echo = {
      name: "echo",
      tier: "wasm",
      riskTier: "approve",
      gitSha: "abc12345",
      pendingDeploy: null,
    } as const;
    vi.mocked(api.skills.list)
      .mockResolvedValueOnce([{ ...echo, disabled: true }])
      .mockResolvedValue([{ ...echo, disabled: false }]);
    vi.mocked(api.mcp.listServers)
      .mockResolvedValueOnce([makeServer()])
      .mockResolvedValue([makeServer({ approvedToolCount: 4 })]);
    await render(<AgentScreen />);

    await expect.element(page.getByText(deploy.text)).toBeVisible();
    await expect.element(page.getByText("disabled", { exact: true })).toBeVisible();
    expect(vi.mocked(api.questions.waiting)).toHaveBeenCalledWith({ conversationId: null });
    await page.getByRole("button", { name: "✅ Approve" }).click();

    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("✅ Approved: 'echo' is now live (abc1234).");
    await expect.element(page.getByText("enabled", { exact: true })).toBeVisible();
    await expect.element(page.getByText("4/5")).toBeVisible();
    expect(vi.mocked(api.questions.answer).mock.calls).toEqual([[{ code: "skill2:d-1:approve" }]]);
  });

  it("renders rows for each panel once the reads resolve", async () => {
    vi.mocked(api.profiles.list).mockResolvedValue([
      makeProfile({ name: "Org-wide", userId: null }),
    ]);
    vi.mocked(api.models.list).mockResolvedValue(["claude-opus-4-8", "claude-sonnet-4-6"]);
    vi.mocked(api.mcp.listServers).mockResolvedValue([makeServer()]);
    vi.mocked(api.skills.list).mockResolvedValue([makeSkill()]);

    await render(<AgentScreen />);

    // Profiles: name + org/user scope pill.
    await expect.element(page.getByText("Org-wide")).toBeVisible();
    await expect.element(page.getByText("org", { exact: true })).toBeVisible();
    // Models: each selectable model is a chip.
    await expect.element(page.getByText("claude-sonnet-4-6")).toBeVisible();
    // MCP: name, the approved/total tool count, and the approval pill.
    await expect.element(page.getByText("filesystem")).toBeVisible();
    await expect.element(page.getByText("3/5")).toBeVisible();
    await expect.element(page.getByText("approved")).toBeVisible();
    // Skills: name + the short commit sha.
    await expect.element(page.getByText("summarize")).toBeVisible();
    await expect.element(page.getByText("abcdef12")).toBeVisible();
  });

  it("shows each panel's empty state when a read returns nothing", async () => {
    await render(<AgentScreen />);
    await expect.element(page.getByText("No profiles.")).toBeVisible();
    await expect.element(page.getByText("No selectable models.")).toBeVisible();
    await expect.element(page.getByText("No MCP servers.")).toBeVisible();
    await expect.element(page.getByText("No skills.")).toBeVisible();
  });

  it("surfaces a failed read as an inline error under its panel heading", async () => {
    vi.mocked(api.profiles.list).mockRejectedValue({ data: { code: "forbidden" } });
    await render(<AgentScreen />);
    // The heading stays anchored while the body shows the transport code.
    await expect.element(page.getByText("Profiles")).toBeVisible();
    await expect.element(page.getByText("forbidden")).toBeVisible();
  });
});
