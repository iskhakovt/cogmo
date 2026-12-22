import { err as failure, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { ReadValueError } from "../secrets/replace-secret.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import { type LoadDeps, runCli } from "./run.js";
import { type SecretsCliDeps, secretsCli } from "./secrets.js";

const VALUE = "sk-new-value";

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
  const loadDeps = vi.fn<LoadDeps<SecretsCliDeps>>(async () => ({
    runInTx: fakeRunInTx,
    secretsStore,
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

  it.each([
    ["tavily", ok(VALUE), /No secret with that name is stored[\s\S]*Stored: tavily_api_key/],
    ["egress-ca/1", ok(VALUE), /cogmo skills rotate-egress-ca/],
    ["github_identity:default", ok(VALUE), /cogmo setup/],
    ["tavily_api_key", ok(""), /The value is empty\. Nothing changed\./],
    ["tavily_api_key", failure({ kind: "several_lines" }), /takes one line/],
    ["tavily_api_key", failure({ kind: "not_text" }), /isn't UTF-8/],
    ["tavily_api_key", failure({ kind: "cancelled" }), /Cancelled\. Nothing changed\./],
  ] satisfies ReadonlyArray<[string, Result<string, ReadValueError>, RegExp]>)(
    "reports a refusal of %s given %j, writing nothing (exit 1)",
    async (name, value, message) => {
      const { run, secretsStore, out, err } = setup(value);

      expect(await run(["set", name])).toBe(1);

      expect(err.join("\n")).toMatch(message);
      expect(err.join("\n")).not.toContain(VALUE);
      expect(out).toEqual([]);
      expect(secretsStore.replaceSecretValue).not.toHaveBeenCalled();
    },
  );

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
