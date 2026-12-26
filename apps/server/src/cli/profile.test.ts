import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { Profile } from "../agent/store/index.js";
import {
  captureIo,
  fakeRunInTx,
  mcpServer,
  mockAgentStore,
  mockMcpStore,
} from "../test/factories.js";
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
  private: false,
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
  const mcpStore = mockMcpStore();
  const loadDeps = vi.fn<LoadDeps<ProfileCliDeps>>(async () => ({
    runInTx: fakeRunInTx,
    agentStore,
    mcpStore,
  }));
  const { io, out, err } = captureIo();
  const run = (...argv: string[]) => runCli(profileCli(io, loadDeps), argv, io);
  return { run, agentStore, mcpStore, loadDeps, out, err };
}

describe("profileCli", () => {
  it("lists profiles with their owner and tools", async () => {
    const { run, out } = setup();
    expect(await run("list")).toBe(0);
    expect(out).toEqual(["name\tid\towner\tprivate\ttools", "research\tp-1\tuser\tno\t*"]);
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

  it("warns that a private server named by a shared profile offers it nothing", async () => {
    const { run, mcpStore, err } = setup();
    mcpStore.listServers.mockResolvedValue([
      mcpServer({ name: "mail", private: true }),
      mcpServer({ name: "github" }),
    ]);
    expect(await run("tools", "research", "mcp__mail__*", "mcp__github__*")).toBe(0);
    expect(err).toEqual([
      "warning: private tool servers offer nothing to a profile that isn't private: mail. Name them in one marked with `cogmo profile private`.",
    ]);
  });

  it("changes nothing when the servers can't be read", async () => {
    const { run, agentStore, mcpStore } = setup();
    mcpStore.listServers.mockRejectedValue(new Error("down"));
    await run("tools", "research", "mcp__mail__*").catch(() => undefined);
    expect(agentStore.updateProfile).not.toHaveBeenCalled();
  });

  it("warns of the same when it shows the tools", async () => {
    const { run, mcpStore, out, err } = setup({
      listProfiles: vi.fn().mockResolvedValue([{ ...RESEARCH, toolSet: ["mcp__mail__*"] }]),
    });
    mcpStore.listServers.mockResolvedValue([mcpServer({ name: "mail", private: true })]);
    expect(await run("tools", "research")).toBe(0);
    expect(out).toEqual(["mcp__mail__*"]);
    expect(err.join("\n")).toContain("offer nothing to a profile that isn't private: mail");
  });

  it("lists an entry that holds a space in quotes, apart from its neighbours", async () => {
    const { run, out } = setup({
      listProfiles: vi.fn().mockResolvedValue([{ ...RESEARCH, toolSet: ["!a b", "c"] }]),
    });
    expect(await run("list")).toBe(0);
    expect(out[1]).toBe('research\tp-1\tuser\tno\t"!a b" c');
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
    ["a list in one pair of quotes", "web_search fetch_url", /Quote each entry by itself/],
    ["a pattern with an unclosed brace", "mcp__{github,linear__*", /one pattern/],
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

  it("says what in a private profile's tool set reaches outside, and what offers nothing", async () => {
    const mail = { ...RESEARCH, private: true };
    const { run, err } = setup({
      listProfiles: vi.fn().mockResolvedValue([mail]),
      updateProfile: vi.fn(async (_tx, _id, changes) => ok({ ...mail, ...changes })),
    });
    const tools = ["memory_recall", "mcp__mail__*", "web_search", "write_file", "sub*"];
    expect(await run("tools", "research", ...tools)).toBe(0);
    expect(err).toEqual([
      expect.stringContaining("somewhere else: mcp__mail__*, web_search."),
      expect.stringContaining("not offered in a private profile: write_file"),
      expect.stringContaining("offer nothing: sub*"),
    ]);
  });

  describe("private", () => {
    it("says what would change and changes nothing without --yes", async () => {
      const { run, agentStore, out, err } = setup();
      expect(await run("private", "research")).toBe(0);
      expect(agentStore.markProfilePrivate).not.toHaveBeenCalled();
      expect(out[0]).toContain("can't be undone. With --yes:");
      expect(out.join("\n")).toContain(
        "saved under generated/, inbound/, normalized/, direct-voice/ is hidden",
      );
      expect(out.join("\n")).toContain("Its models: claude-test.");
      expect(err.join("\n")).toContain("offer nothing: *");
    });

    it("marks it with --yes", async () => {
      const { run, agentStore, out } = setup();
      expect(await run("private", "research", "--yes")).toBe(0);
      expect(agentStore.markProfilePrivate).toHaveBeenCalledWith(expect.anything(), "p-1");
      expect(out[0]).toBe('Profile "research" is private.');
    });

    it("says so when it already is", async () => {
      const { run, out } = setup({
        listProfiles: vi.fn().mockResolvedValue([{ ...RESEARCH, private: true }]),
        markProfilePrivate: vi.fn().mockResolvedValue(false),
      });
      expect(await run("private", "research", "--yes")).toBe(0);
      expect(out[0]).toBe('Profile "research" is already private.');
    });

    it("refuses the profile new chats start with (exit 1)", async () => {
      const { run, agentStore, err } = setup({
        getDefaultProfile: vi.fn().mockResolvedValue({ id: "p-1" }),
      });
      expect(await run("private", "research", "--yes")).toBe(1);
      expect(err.join("\n")).toContain("the profile new chats start with");
      expect(agentStore.markProfilePrivate).not.toHaveBeenCalled();
    });
  });

  it.each([[["--help"]], [["tools", "--help"]], [["list", "--help"]], [["private", "--help"]]])(
    "prints help for %j, loading nothing",
    async (argv) => {
      const { run, loadDeps } = setup();
      expect(await run(...argv)).toBe(0);
      expect(loadDeps).not.toHaveBeenCalled();
    },
  );
});
