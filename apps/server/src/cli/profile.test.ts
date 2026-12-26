import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { Profile } from "../agent/store/index.js";
import { captureIo, fakeRunInTx, mockAgentStore } from "../test/factories.js";
import { type ProfileCliDeps, profileCli } from "./profile.js";
import { type LoadDeps, runCli } from "./run.js";

const RESEARCH: Profile = {
  basePrompt: "",
  model: "claude-test",
  summarizationModel: null,
  extractionModel: null,
  autoRecall: "heuristic",
  voiceMode: "auto",
  memoryScope: null,
  profileClass: null,
  streamChunkChars: 4000,
  streamEdits: true,
  codingAutoapproveMode: "off",
  id: "p-1",
  userId: "user-1",
  name: "research",
  toolSet: ["*"],
};

function setup(overrides?: Parameters<typeof mockAgentStore>[0]) {
  const agentStore = mockAgentStore({
    listProfiles: vi.fn().mockResolvedValue([RESEARCH]),
    updateProfile: vi.fn(async (_tx, _id, changes) => ok({ ...RESEARCH, ...changes })),
    ...overrides,
  });
  const loadDeps = vi.fn<LoadDeps<ProfileCliDeps>>(async () => ({
    runInTx: fakeRunInTx,
    agentStore,
  }));
  const { io, out, err } = captureIo();
  const run = (...argv: string[]) => runCli(profileCli(io, loadDeps), argv, io);
  return { run, agentStore, loadDeps, out, err };
}

describe("profileCli", () => {
  it("lists profiles with their owner and tools", async () => {
    const { run, out } = setup();
    expect(await run("list")).toBe(0);
    expect(out).toEqual(["name\tid\towner\ttools", "research\tp-1\tuser\t*"]);
  });

  it("sets the tools given", async () => {
    const { run, agentStore, out, err } = setup();
    expect(await run("tools", "research", "web_search", "mcp__github__*")).toBe(0);
    expect(agentStore.updateProfile).toHaveBeenCalledWith(expect.anything(), "p-1", {
      toolSet: ["web_search", "mcp__github__*"],
    });
    expect(out.join("\n")).toContain("web_search mcp__github__*");
    expect(err).toEqual([]);
  });

  it("lists an entry that holds a space in quotes, apart from its neighbours", async () => {
    const { run, out } = setup({
      listProfiles: vi.fn().mockResolvedValue([{ ...RESEARCH, toolSet: ["!a b", "c"] }]),
    });
    expect(await run("list")).toBe(0);
    expect(out[1]).toBe('research\tp-1\tuser\t"!a b" c');
  });

  it("takes a profile whose name starts with a dash, after --", async () => {
    const { run, agentStore } = setup({
      listProfiles: vi.fn().mockResolvedValue([{ ...RESEARCH, name: "-research" }]),
    });
    expect(await run("tools", "--", "-research", "web_search")).toBe(0);
    expect(agentStore.updateProfile).toHaveBeenCalledWith(expect.anything(), "p-1", {
      toolSet: ["web_search"],
    });
  });

  it.each([
    ["a list in one pair of quotes", "web_search fetch_url", /quote each by itself/],
    ["a pattern too long to compile", "a".repeat(65_537), /exceeds maximum/],
    ["a pattern with an unclosed brace", "mcp__{github,linear__*", /not a valid pattern/],
    ["a pattern with an unclosed bracket", "mcp__[a", /not a valid pattern/],
    ["an option it doesn't have", "--nothing", /--nothing/],
  ])("refuses %s (exit 2)", async (_case, tool, message) => {
    const { run, loadDeps, err } = setup();
    expect(await run("tools", "research", tool)).toBe(2);
    expect(err.join("\n")).toMatch(message);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it("shows the tools, changing nothing, when none is given", async () => {
    const { run, agentStore, out } = setup();
    expect(await run("tools", "research")).toBe(0);
    expect(out).toEqual(["*"]);
    expect(agentStore.updateProfile).not.toHaveBeenCalled();
  });

  it("says so when the tool set shown is empty", async () => {
    const { run, out, err } = setup({
      listProfiles: vi.fn().mockResolvedValue([{ ...RESEARCH, toolSet: [] }]),
    });
    expect(await run("tools", "research")).toBe(0);
    expect(out).toEqual([]);
    expect(err).toEqual(["(no tools)"]);
  });

  it("empties the tool set only when told to", async () => {
    const { run, agentStore } = setup();
    expect(await run("tools", "research", "--none")).toBe(0);
    expect(agentStore.updateProfile).toHaveBeenCalledWith(expect.anything(), "p-1", {
      toolSet: [],
    });
  });

  it("refuses tools together with --none (exit 2)", async () => {
    const { run, loadDeps } = setup();
    expect(await run("tools", "research", "a", "--none")).toBe(2);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it("warns that an exclusion beside another entry takes nothing away", async () => {
    const { run, err } = setup();
    expect(await run("tools", "research", "*", "!mcp__github__*")).toBe(0);
    expect(err.join("\n")).toContain("!mcp__github__* takes nothing away");
  });

  it.each([
    ["an unknown name", {}, "reserch", /No profile named "reserch"\. Profiles: research/],
    [
      "a shared name",
      {
        listProfiles: vi
          .fn()
          .mockResolvedValue([RESEARCH, { ...RESEARCH, id: "p-2", userId: null }]),
      },
      "research",
      /give one's id, p-1 or p-2/,
    ],
    ["no user", { getFirstUser: vi.fn().mockResolvedValue(undefined) }, "research", /cogmo setup/],
  ])("reports %s (exit 1)", async (_case, overrides, name, message) => {
    const { run, agentStore, err } = setup(overrides);
    expect(await run("tools", name, "a")).toBe(1);
    expect(err.join("\n")).toMatch(message);
    expect(agentStore.updateProfile).not.toHaveBeenCalled();
  });

  it.each([[["--help"]], [["tools", "--help"]], [["list", "--help"]]])(
    "prints help for %j, loading nothing",
    async (argv) => {
      const { run, loadDeps } = setup();
      expect(await run(...argv)).toBe(0);
      expect(loadDeps).not.toHaveBeenCalled();
    },
  );
});
