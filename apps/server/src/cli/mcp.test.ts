import { describe, expect, it, vi } from "vitest";
import {
  captureIo,
  fakeRunInTx,
  mcpServer,
  mockAgentStore,
  mockMcpStore,
} from "../test/factories.js";
import { type McpCliDeps, mcpCli } from "./mcp.js";
import { type LoadDeps, runCli } from "./run.js";

const MAIL = mcpServer({
  config: {
    transport: "http",
    url: "https://mail.example/mcp",
    headers: { Authorization: { kind: "secret", name: "mcp:mail:authorization" } },
  },
});

function setup(
  profiles: ReadonlyArray<{ id?: string; name: string; toolSet: string[]; private: boolean }>,
) {
  const mcpStore = mockMcpStore();
  mcpStore.listServers.mockResolvedValue([MAIL]);
  const agentStore = mockAgentStore({ listProfiles: vi.fn().mockResolvedValue(profiles) });
  const loadDeps = vi.fn<LoadDeps<McpCliDeps>>(async () => ({
    runInTx: fakeRunInTx,
    agentStore,
    mcpStore,
  }));
  const { io, out, err } = captureIo();
  const run = (...argv: string[]) => runCli(mcpCli(io, loadDeps), argv, io);
  return { run, mcpStore, agentStore, loadDeps, out, err };
}

describe("mcpCli private", () => {
  it("marks the server and says who gets its tools, who doesn't, and which secrets it keeps", async () => {
    const { run, mcpStore, out } = setup([
      { name: "post", toolSet: ["mcp__mail__*"], private: true },
      { name: "chat", toolSet: ["mcp__mail__read"], private: false },
    ]);

    expect(await run("private", "mail")).toBe(0);

    expect(mcpStore.markServerPrivate).toHaveBeenCalledWith(expect.anything(), "mcp-1");
    expect(out).toEqual([
      'Tool server "mail" is private.',
      "Offered to: post",
      "Withheld from these, which aren't private: chat",
      "Refused to skills: mcp:mail:authorization",
    ]);
  });

  it("tells two profiles of one name apart by their ids", async () => {
    const { run, out } = setup([
      { id: "p-1", name: "mail", toolSet: ["mcp__mail__*"], private: true },
      { id: "p-2", name: "mail", toolSet: ["mcp__mail__*"], private: false },
    ]);

    expect(await run("private", "mail")).toBe(0);

    expect(out).toContain("Offered to: mail (p-1)");
    expect(out).toContain("Withheld from these, which aren't private: mail (p-2)");
  });

  it("warns of a server that isn't private and uses the same secret", async () => {
    const { run, mcpStore, err } = setup([]);
    const other = { ...MAIL, id: "mcp-2" };
    mcpStore.listServers.mockResolvedValue([
      MAIL,
      { ...other, name: "calendar" },
      { ...other, id: "mcp-3", name: "contacts", private: true },
      mcpServer({ id: "mcp-4", name: "github" }),
    ]);

    expect(await run("private", "mail")).toBe(0);

    expect(err).toEqual([expect.stringMatching(/may reach the same data: calendar$/)]);
  });

  it("says how to give it to a profile when none has it", async () => {
    const { run, mcpStore, out } = setup([]);
    mcpStore.markServerPrivate.mockResolvedValue(false);

    expect(await run("private", "mail")).toBe(0);

    expect(out.join("\n")).toContain('Tool server "mail" is already private.');
    expect(out.join("\n")).toContain("'mcp__mail__*'");
  });

  it("refuses an unknown server, naming those there are (exit 1)", async () => {
    const { run, mcpStore, err } = setup([]);
    expect(await run("private", "male")).toBe(1);
    expect(err).toEqual(['No tool server named "male". Servers: mail']);
    expect(mcpStore.markServerPrivate).not.toHaveBeenCalled();
  });

  it("says when no server is configured (exit 1)", async () => {
    const { run, mcpStore, err } = setup([]);
    mcpStore.listServers.mockResolvedValue([]);
    expect(await run("private", "mail")).toBe(1);
    expect(err.join("\n")).toContain("/mcp add");
  });

  it("refuses before setup has made a user (exit 1)", async () => {
    const { run, agentStore, err } = setup([]);
    vi.mocked(agentStore.getFirstUser).mockResolvedValue(undefined);
    expect(await run("private", "mail")).toBe(1);
    expect(err.join("\n")).toContain("cogmo setup");
  });

  it("needs a server name (exit 2), loading nothing", async () => {
    const { run, loadDeps } = setup([]);
    expect(await run("private")).toBe(2);
    expect(loadDeps).not.toHaveBeenCalled();
  });
});
