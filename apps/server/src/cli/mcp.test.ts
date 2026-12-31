import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { McpToolPin } from "../mcp/config.js";
import { expectDefined } from "../test/assertions.js";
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
  profiles: ReadonlyArray<{ id: string; name: string; toolSet: string[]; private: boolean }>,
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
      { id: "p-1", name: "post", toolSet: ["mcp__mail__*"], private: true },
      { id: "p-2", name: "chat", toolSet: ["mcp__mail__read"], private: false },
    ]);

    expect(await run("private", "mail")).toBe(0);

    expect(mcpStore.markServerPrivate).toHaveBeenCalledWith(expect.anything(), "mcp-1");
    expect(out).toEqual([
      'Tool server "mail" is private.',
      "Named by these private profiles, which get the tools their entries match: post (p-1)",
      "Withheld from these, which aren't private: chat (p-2)",
      "Refused to skills: mcp:mail:authorization",
    ]);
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

describe("mcpCli trust", () => {
  const LOCAL = mcpServer({
    name: "local",
    approvalStatus: "pending",
    config: {
      transport: "stdio",
      command: "tool-server",
      args: ["--read only"],
      env: { TOKEN: { kind: "secret", name: "mcp:local:token" } },
    },
  });

  it("trusts a stdio server and says what it runs and is given", async () => {
    const { run, mcpStore, out } = setup([]);
    mcpStore.listServers.mockResolvedValue([LOCAL]);

    expect(await run("trust", "local")).toBe(0);

    expect(mcpStore.trustServer).toHaveBeenCalledWith(expect.anything(), LOCAL.id);
    expect(out).toEqual([
      'Tool server "local" is trusted.',
      'It runs: ["tool-server","--read only"]',
      "It is given: mcp:local:token",
      "Next, in chat: /mcp approve local",
    ]);
  });

  it("says when it was trusted already", async () => {
    const { run, mcpStore, out } = setup([]);
    mcpStore.listServers.mockResolvedValue([{ ...LOCAL, trusted: true }]);
    mcpStore.trustServer.mockResolvedValue(false);
    expect(await run("trust", "local")).toBe(0);
    expect(out[0]).toContain("already trusted");
  });

  it("refuses a server reached over HTTP and an unknown one (exit 1)", async () => {
    const { run, mcpStore, err } = setup([]);
    expect(await run("trust", "mail")).toBe(1);
    expect(await run("trust", "male")).toBe(1);
    expect(err).toEqual([
      expect.stringContaining("over HTTP"),
      'No tool server named "male". Servers: mail',
    ]);
    expect(mcpStore.trustServer).not.toHaveBeenCalled();
  });
});

describe("mcpCli approve", () => {
  const HASH = "bb22";
  const PIN: McpToolPin = {
    id: "pin-1",
    serverId: MAIL.id,
    toolName: "send",
    schemaHash: HASH,
    schemaSnapshot: { description: `Send ${"x".repeat(50_000)}END`, inputSchema: {} },
    approvalStatus: "pending",
    approvedSnapshot: { description: "Send", inputSchema: {} },
    createdAt: new Date(0),
  };

  function pinned(pin: McpToolPin | undefined) {
    const cli = setup([]);
    cli.mcpStore.getToolPin.mockResolvedValue(pin);
    cli.mcpStore.approveTool.mockResolvedValue({ kind: "approved", toolName: "send" });
    return cli;
  }

  it("prints a change whole, with the command that approves that revision", async () => {
    const { run, mcpStore, out } = pinned(PIN);
    expect(await run("approve", "mail", "send")).toBe(0);
    expect(out.join("\n")).toContain(PIN.schemaSnapshot.description);
    expect(out.at(-1)).toBe(`To approve it: cogmo mcp approve --revision ${HASH} mail send`);
    expect(mcpStore.approveTool).not.toHaveBeenCalled();
  });

  it("approves the revision it is given", async () => {
    const { run, mcpStore, out } = pinned(PIN);
    expect(await run("approve", "mail", "send", "--revision", HASH)).toBe(0);
    expect(mcpStore.approveTool).toHaveBeenCalledWith(expect.anything(), {
      pinId: "pin-1",
      revision: HASH,
    });
    expect(out).toEqual(['Tool "mail.send" approved.']);
  });

  it("prints a command that keeps an odd name whole, and takes it", async () => {
    const { run, mcpStore, out } = pinned(PIN);
    const odd = "-it's $HOME";
    expect(await run("approve", "--", "mail", odd)).toBe(0);
    expect(mcpStore.getToolPin).toHaveBeenCalledWith(expect.anything(), MAIL.id, odd);
    const command = expectDefined(out.at(-1), "command").replace("To approve it: cogmo mcp ", "");
    const argv = execFileSync("sh", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" });
    expect(argv.trimEnd().split("\n")).toEqual([
      ...["approve", "--revision", HASH, "--", "mail", odd],
    ]);
  });

  it("refuses another revision, a part of this one included", async () => {
    const { run, mcpStore, err } = pinned(PIN);
    expect(await run("approve", "mail", "send", "--revision", "aa11")).toBe(1);
    expect(await run("approve", "mail", "send", "--revision", "bb")).toBe(1);
    expect(mcpStore.approveTool).not.toHaveBeenCalled();
    expect(err[0]).toContain("nothing was approved");
  });

  it("has nothing to show for a tool never approved, an unknown one or an unknown server", async () => {
    const never = pinned({ ...PIN, approvedSnapshot: null });
    expect(await never.run("approve", "mail", "send", "--revision", HASH)).toBe(1);
    expect(never.err).toEqual([expect.stringContaining("/mcp approve mail send")]);
    expect(never.mcpStore.approveTool).not.toHaveBeenCalled();

    const unknown = pinned(undefined);
    expect(await unknown.run("approve", "mail", "sned")).toBe(1);
    expect(await unknown.run("approve", "male", "send")).toBe(1);
    expect(unknown.err).toEqual([
      'Tool server "mail" has no tool "sned".',
      'No tool server named "male". Servers: mail',
    ]);
  });
});
