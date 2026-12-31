import { err as failure, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { McpServer } from "../mcp/config.js";
import type { McpStore } from "../mcp/store/index.js";
import type { ReadValueError } from "../secrets/replace-secret.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import { type LoadDeps, runCli } from "./run.js";
import { type SecretsCliDeps, secretsCli } from "./secrets.js";

const VALUE = "sk-new-value";

const MAIL_SERVER: McpServer = {
  id: "mcp-1",
  name: "mail",
  config: {
    transport: "http",
    url: "https://mail.example/mcp",
    headers: { Authorization: { kind: "secret", name: "mcp:mail:authorization" } },
  },
  enabled: true,
  approvalStatus: "pending",
  private: false,
  trusted: false,
  lastConnectedAt: null,
  lastError: null,
  createdAt: new Date(0),
};

function setup(value: Result<string, ReadValueError>) {
  const secretsStore = mock<SecretsStore>();
  secretsStore.getSecretMeta.mockImplementation(async (_tx, name) =>
    name === "tavily_api_key"
      ? { id: "s1", name, description: null, validatedAt: null }
      : undefined,
  );
  secretsStore.replaceSecretValue.mockResolvedValue(true);
  secretsStore.listSecrets.mockResolvedValue([
    { id: "s1", name: "tavily_api_key", description: null, validatedAt: null },
  ]);
  const mcpStore = mock<McpStore>();
  mcpStore.listServers.mockResolvedValue([MAIL_SERVER]);
  const loadDeps = vi.fn<LoadDeps<SecretsCliDeps>>(async () => ({
    runInTx: fakeRunInTx,
    secretsStore,
    mcpStore,
    readValue: async () => value,
  }));
  const { io, out, err } = captureIo();
  return {
    run: (argv: readonly string[]) => runCli(secretsCli(io, loadDeps), argv, io),
    secretsStore,
    loadDeps,
    out,
    err,
  };
}

describe("secretsCli set", () => {
  it("replaces the secret and says to restart serve, never showing the value (exit 0)", async () => {
    const { run, secretsStore, out, err } = setup(ok(VALUE));

    expect(await run(["set", "tavily_api_key"])).toBe(0);

    expect(secretsStore.replaceSecretValue).toHaveBeenCalledWith(expect.anything(), "s1", VALUE);
    expect(out.join("\n")).toContain('Replaced the secret "tavily_api_key".');
    expect(out.join("\n")).toContain("Restart `cogmo serve`");
    expect([...out, ...err].join("\n")).not.toContain(VALUE);
  });

  it("stores the secret an MCP server's config names, never showing the value (exit 0)", async () => {
    const { run, secretsStore, out, err } = setup(ok(VALUE));

    expect(await run(["set", "mcp:mail:authorization"])).toBe(0);

    expect(secretsStore.putSecret).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "mcp:mail:authorization", plaintext: VALUE }),
    );
    expect(out.join("\n")).toContain('Stored the secret "mcp:mail:authorization".');
    expect([...out, ...err].join("\n")).not.toContain(VALUE);
  });

  it("stores a skill's new secret, saying how the skill gets it and not the value (exit 0)", async () => {
    const { run, secretsStore, out, err } = setup(ok(VALUE));

    expect(await run(["set", "skill:weather"])).toBe(0);

    expect(secretsStore.putSecret).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "skill:weather", plaintext: VALUE }),
    );
    expect(out.join("\n")).toContain('Stored the secret "skill:weather".');
    expect(out.join("\n")).toContain("`secrets` in its SKILL.md");
    expect([...out, ...err].join("\n")).not.toContain(VALUE);
  });

  it.each([
    ["mcp:mail:typo", ok(VALUE), /add the server first/],
    ["skill:Weather", ok(VALUE), /"skill:" and then up to 64 lower-case letters/],
    ["tavily", ok(VALUE), /No secret with that name is stored[\s\S]*Stored: tavily_api_key/],
    ["egress-ca/1", ok(VALUE), /cogmo skills rotate-egress-ca/],
    ["github_identity:default", ok(VALUE), /cogmo setup/],
    ["tavily_api_key", ok(""), /The value is empty\. Nothing changed\./],
    ["tavily_api_key", failure({ kind: "terminal" }), /redirect it from a file/],
    ["tavily_api_key", failure({ kind: "not_text" }), /isn't UTF-8/],
  ] satisfies ReadonlyArray<[string, Result<string, ReadValueError>, RegExp]>)(
    "reports a refusal of %s given %j, writing nothing (exit 1)",
    async (name, value, message) => {
      const { run, secretsStore, out, err } = setup(value);

      expect(await run(["set", name])).toBe(1);

      expect(err.join("\n")).toMatch(message);
      expect(err.join("\n")).not.toContain(VALUE);
      expect(out).toEqual([]);
      expect(secretsStore.replaceSecretValue).not.toHaveBeenCalled();
      expect(secretsStore.putSecret).not.toHaveBeenCalled();
    },
  );

  it("reports a secret another command stored meanwhile, leaving it (exit 1)", async () => {
    const { run, secretsStore, out, err } = setup(ok(VALUE));
    secretsStore.getSecretMeta.mockResolvedValueOnce(undefined).mockResolvedValue({
      id: "s2",
      name: "mcp:mail:authorization",
      description: null,
      validatedAt: null,
    });

    expect(await run(["set", "mcp:mail:authorization"])).toBe(1);

    expect(err.join("\n")).toContain("run this again to replace it");
    expect(out).toEqual([]);
    expect(secretsStore.putSecret).not.toHaveBeenCalled();
  });

  it.each([
    [["set", "tavily_api_key", VALUE]],
    [[VALUE]],
    [["set", "tavily_api_key", `--value=${VALUE}`]],
    [["set", "tavily_api_key", "--value", VALUE]],
    [["set", `--value=${VALUE}`, "tavily_api_key"]],
    [["set", "tavily_api_key", `-h${VALUE}`]],
    [["set", "tavily_api_key", VALUE, "--help", "--help"]],
    [["set", "tavily_api_key", VALUE, "--help=yes"]],
  ])("refuses a value among the arguments without repeating it (exit 2)", async (args) => {
    const { run, loadDeps, out, err } = setup(ok(VALUE));

    expect(await run(args)).toBe(2);

    expect(err.join("\n")).toContain("error:");
    expect([...out, ...err].join("\n")).not.toContain(VALUE);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it.each([[["--help"]], [["set", "--help"]]])(
    "prints help for %j, loading nothing",
    async (argv) => {
      const { run, loadDeps, out } = setup(ok(VALUE));
      expect(await run(argv)).toBe(0);
      expect(out.join("\n")).toContain("secrets");
      expect(loadDeps).not.toHaveBeenCalled();
    },
  );

  it("requires a name (exit 2)", async () => {
    const { run, err } = setup(ok(VALUE));
    expect(await run(["set"])).toBe(2);
    expect(err.join("\n")).toContain("with the secret's name and nothing else");
  });

  it("doesn't repeat a key given in place of the name (exit 1)", async () => {
    const { run, err } = setup(ok(VALUE));
    expect(await run(["set", VALUE])).toBe(1);
    expect(err.join("\n")).not.toContain(VALUE);
  });
});
