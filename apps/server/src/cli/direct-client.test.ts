import { err as failed, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../test/assertions.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import type { DirectClientStore } from "../transport/store/index.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { type DirectClientCliDeps, directClientCli } from "./direct-client.js";
import { type CliIo, type LoadDeps, runCli } from "./run.js";

function run(argv: readonly string[], deps: DirectClientCliDeps, io: CliIo): Promise<number> {
  return runCli(
    directClientCli(io, async () => deps),
    argv,
    io,
  );
}

function deps() {
  const transportStore = mock<DirectClientStore>();
  transportStore.insertDirectClient.mockResolvedValue(ok({ id: "c1" }));
  transportStore.rotateDirectClientToken.mockResolvedValue(ok({ id: "c1" }));
  transportStore.revokeDirectClient.mockResolvedValue(ok({ id: "c1" }));
  transportStore.listDirectClients.mockResolvedValue([]);
  return { runInTx: fakeRunInTx, transportStore };
}

const TOKEN_LINE = /^[A-Za-z0-9_-]{43}$/;

describe("directClientCli", () => {
  it.each([
    [[]],
    [["--help"]],
    [["add", "--help"]],
    [["rotate", "--help"]],
    [["revoke", "--help"]],
    [["list", "--help"]],
  ])("prints help for %j on stdout, exits 0, and loads nothing", async (argv) => {
    const loadDeps = vi.fn<LoadDeps<DirectClientCliDeps>>(async () => deps());
    const { io, out, err } = captureIo();

    const code = await runCli(directClientCli(io, loadDeps), argv, io);

    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/^direct-client/);
    expect(err).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  describe("add", () => {
    it("prints the token on its own first line and stores only its hash", async () => {
      const { io, out, err } = captureIo();
      const d = deps();

      expect(await run(["add", "console"], d, io)).toBe(0);

      const [token, ...rest] = out;
      expect(token).toMatch(TOKEN_LINE);
      expect(rest.join("\n")).toContain('Added Direct client "console"');
      expect(rest.join("\n")).toContain("shown only once");
      expect(err).toEqual([]);
      expect(d.transportStore.insertDirectClient).toHaveBeenCalledWith(expect.anything(), {
        name: "console",
        tokenHash: hashBearerToken(expectDefined(token, "token line")),
      });
    });

    it("reports a name an active client holds and prints no token (exit 1)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.transportStore.insertDirectClient.mockResolvedValue(failed({ kind: "name_taken" }));

      expect(await run(["add", "console"], d, io)).toBe(1);

      expect(out).toEqual([]);
      expect(err.join("\n")).toContain('An active Direct client named "console" already exists.');
    });

    it("rejects an invalid name before loading anything (exit 2)", async () => {
      const loadDeps = vi.fn<LoadDeps<DirectClientCliDeps>>(async () => deps());
      const { io, out, err } = captureIo();

      expect(await runCli(directClientCli(io, loadDeps), ["add", "Bad Name"], io)).toBe(2);

      expect(out).toEqual([]);
      expect(err.join("\n")).toContain('Invalid client name "Bad Name"');
      expect(loadDeps).not.toHaveBeenCalled();
    });
  });

  describe("rotate", () => {
    it("prints the new token first and stores its hash", async () => {
      const { io, out } = captureIo();
      const d = deps();

      expect(await run(["rotate", "console"], d, io)).toBe(0);

      const [token, ...rest] = out;
      expect(token).toMatch(TOKEN_LINE);
      expect(rest.join("\n")).toContain('Rotated the token of Direct client "console"');
      expect(d.transportStore.rotateDirectClientToken).toHaveBeenCalledWith(expect.anything(), {
        name: "console",
        tokenHash: hashBearerToken(expectDefined(token, "token line")),
      });
    });

    it("reports an unknown name (exit 1)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.transportStore.rotateDirectClientToken.mockResolvedValue(failed({ kind: "not_found" }));

      expect(await run(["rotate", "ghost"], d, io)).toBe(1);

      expect(out).toEqual([]);
      expect(err.join("\n")).toContain('No active Direct client named "ghost".');
    });
  });

  describe("revoke", () => {
    it("revokes the active client", async () => {
      const { io, out } = captureIo();
      const d = deps();

      expect(await run(["revoke", "console"], d, io)).toBe(0);

      expect(out.join("\n")).toContain('Revoked Direct client "console"');
      expect(d.transportStore.revokeDirectClient).toHaveBeenCalledWith(expect.anything(), {
        name: "console",
        now: expect.any(Date),
      });
    });

    it("reports an unknown name (exit 1)", async () => {
      const { io, err } = captureIo();
      const d = deps();
      d.transportStore.revokeDirectClient.mockResolvedValue(failed({ kind: "not_found" }));

      expect(await run(["revoke", "ghost"], d, io)).toBe(1);

      expect(err.join("\n")).toContain('No active Direct client named "ghost".');
    });
  });

  describe("list", () => {
    it("prints a row per client", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.transportStore.listDirectClients.mockResolvedValue([
        {
          id: "c1",
          name: "console",
          status: "active",
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
          revokedAt: null,
        },
        {
          id: "c2",
          name: "old",
          status: "revoked",
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          revokedAt: new Date("2026-11-02T00:00:00.000Z"),
        },
      ]);

      expect(await run(["list"], d, io)).toBe(0);

      expect(out).toEqual([
        "name\tstatus\tcreated",
        "console\tactive\t2026-12-01T00:00:00.000Z",
        "old\trevoked\t2026-11-01T00:00:00.000Z",
      ]);
    });

    it("says so with no clients", async () => {
      const { io, out } = captureIo();
      expect(await run(["list"], deps(), io)).toBe(0);
      expect(out).toEqual(["No Direct clients."]);
    });
  });
});
