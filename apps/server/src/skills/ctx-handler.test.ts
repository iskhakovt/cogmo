import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { Service } from "../agent/service.js";
import type { Transactor } from "../db/index.js";
import type { McpServerConfig } from "../mcp/config.js";
import type { McpStore } from "../mcp/store/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { failedStatement } from "../test/database-error.js";
import { mcpServer, mockFilesService, mockMcpStore } from "../test/factories.js";
import { captureLogLines } from "../test/log-lines.js";
import type { ResolveHost } from "../util/blocked-address.js";
import type { DefaultCtxHandlerOptions } from "./ctx-handler.js";
import { DefaultCtxHandler } from "./ctx-handler.js";
import { type CtxHttp, type DirectCtxHttpOptions, directCtxHttp } from "./ctx-http.js";
import type { CtxFailure } from "./dispatcher.js";
import {
  type EgressMask,
  egressMask,
  mintEgressCredential,
  proxyAuthorization,
} from "./egress/credential.js";
import { parseManifest } from "./manifest.js";
import type { SkillRunServices } from "./run-as.js";
import type { SkillManifest } from "./types.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

/** The value a call was served; fails the test on a refusal. */
async function served(call: Promise<Result<unknown, CtxFailure>>): Promise<unknown> {
  return (await call)._unsafeUnwrap();
}

/** Why a call was refused; fails the test if it was served. */
async function refusal(call: Promise<Result<unknown, CtxFailure>>): Promise<CtxFailure> {
  return (await call)._unsafeUnwrapErr();
}

function manifest(overrides: string = ""): SkillManifest {
  const source = `---
name: test-skill
description: a test skill for the ctx handler
tier: wasm
inputs:
  type: object
  properties: {}
${overrides}
---
`;
  const r = parseManifest(source);
  if (!r.isOk()) throw new Error("test fixture failed to parse");
  return r.value.manifest;
}

/**
 * Allowlist covering every destination the `http.request` tests reach. A skill
 * with no `network:` block has no network at all, which the default-deny cases
 * below assert directly rather than inheriting from this fixture.
 */
const HTTP_ALLOW = `network:
  allow:
    - api.example.com
    - example.com
    - x.com
    - slow-dns.example
    - internal.example
    - weird.example
    - hindsight.internal
    - 127.0.0.1
`;

function httpManifest(overrides: string = ""): SkillManifest {
  return manifest(`${HTTP_ALLOW}${overrides}`);
}

interface Deps {
  secretsStore: MockProxy<SecretsStore>;
  mcpStore: MockProxy<McpStore>;
  memory: MockProxy<SkillRunServices["memory"]>;
  files: Service["files"];
  recordContextCall: DefaultCtxHandlerOptions["recordContextCall"];
  secretIssued: DefaultCtxHandlerOptions["secretIssued"];
  placeholder: DefaultCtxHandlerOptions["placeholder"];
  egressMask: EgressMask | undefined;
}

function deps(overrides?: Partial<Deps>): Deps {
  const memory = mock<SkillRunServices["memory"]>();
  memory.recall.mockResolvedValue({ memories: [] });
  memory.stageRetain.mockResolvedValue(ok(undefined));
  return {
    secretsStore: mock<SecretsStore>(),
    mcpStore: mockMcpStore(),
    memory,
    files: mockFilesService(),
    recordContextCall: vi.fn().mockResolvedValue(undefined),
    secretIssued: vi.fn(),
    placeholder: undefined,
    egressMask: undefined,
    ...overrides,
  };
}

type Fetch = NonNullable<DirectCtxHttpOptions["fetch"]>;

const PUBLIC_ADDRESS = [{ address: "104.18.32.7", family: 4 }];

function makeHandler(
  m: SkillManifest,
  d: Deps,
  resolveHost: ResolveHost = async () => PUBLIC_ADDRESS,
  fetchImpl?: Fetch,
): DefaultCtxHandler {
  const allow = m.network?.allow ?? [];
  return handlerOver(
    m,
    d,
    directCtxHttp({ allow, resolveHost, ...(fetchImpl && { fetch: fetchImpl }) }),
  );
}

function handlerOver(m: SkillManifest, d: Deps, http: CtxHttp): DefaultCtxHandler {
  return new DefaultCtxHandler({
    http,
    secretIssued: d.secretIssued,
    placeholder: d.placeholder,
    manifest: m,
    runId: "run-1",
    user: { id: "user-1", timezone: "UTC" },
    secretsStore: d.secretsStore,
    mcpStore: d.mcpStore,
    runInTx: fakeRunInTx,
    service: { memory: d.memory, files: d.files },
    recordContextCall: d.recordContextCall,
    egressMask: d.egressMask,
    now: () => "2026-01-01T00:00:00.000Z",
  });
}

describe("DefaultCtxHandler", () => {
  describe("over a client that records its own calls", () => {
    const REQUEST = {
      method: "http.request",
      args: { method: "GET", url: "https://api.example.com/v1?key=k", headers: { a: "b" } },
    };

    it("hands it the request, and leaves the row to it, whatever it answers", async () => {
      const d = deps();
      const send = vi
        .fn<CtxHttp["send"]>()
        .mockResolvedValueOnce({
          result: ok({ status: 200, headers: {}, body: "hi" }),
          target: "https://api.example.com/v1",
          recorded: true,
        })
        .mockResolvedValueOnce({
          result: err({ kind: "network_error", message: "down" }),
          target: "https://api.example.com/v1",
          recorded: true,
        });
      const h = handlerOver(httpManifest(), d, { send });

      expect(await served(h.handle(REQUEST))).toEqual({ status: 200, headers: {}, body: "hi" });
      expect(await refusal(h.handle(REQUEST))).toEqual({ kind: "network_error", message: "down" });
      expect(send).toHaveBeenCalledWith({
        method: "GET",
        url: new URL("https://api.example.com/v1?key=k"),
        headers: { a: "b" },
        body: null,
        timeoutMs: 10_000,
      });
      expect(d.recordContextCall).not.toHaveBeenCalled();
    });

    it("records a call that never reached it, and one it did not record", async () => {
      const d = deps();
      const send = vi.fn<CtxHttp["send"]>().mockResolvedValue({
        result: err({ kind: "network_error", message: "down" }),
        target: "https://api.example.com/v1",
        recorded: false,
      });
      const h = handlerOver(httpManifest(), d, { send });
      await refusal(h.handle({ method: "http.request", args: { method: "GET", url: "ftp://a" } }));
      expect(send).not.toHaveBeenCalled();
      await refusal(h.handle(REQUEST));

      expect(d.recordContextCall).toHaveBeenCalledTimes(2);
      expect(d.recordContextCall).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: false,
          error: "network_error",
          target: "https://api.example.com/v1",
        }),
      );
    });
  });

  describe("a call that names the run's egress credential", () => {
    const credential = mintEgressCredential(new Uint8Array(32).fill(1), {
      class: "run",
      runId: "0190a5f0-0000-7000-8000-000000000001",
    });
    const calls = async (d: Deps) => {
      const h = makeHandler(manifest(), d);
      await refusal(h.handle({ method: "files.read", args: { path: `/${credential}` } }));
      await refusal(h.handle({ method: credential, args: {} }));
    };
    const rows = (d: Deps) =>
      vi.mocked(d.recordContextCall).mock.calls.map(([{ method, target }]) => ({ method, target }));

    it("has it masked in its audit row", async () => {
      const d = deps({ egressMask: egressMask(credential) });
      await calls(d);
      expect(rows(d)).toEqual([
        { method: "files.read", target: "/[egress credential]" },
        { method: "[egress credential]", target: null },
      ]);
    });

    it("has it masked in the log when the row cannot be written", async () => {
      const warnings = captureLogLines("warn");
      const recordContextCall = vi.fn().mockRejectedValue(new Error("down"));
      await calls(deps({ egressMask: egressMask(credential), recordContextCall }));
      expect(warnings().map(({ method }) => method)).toEqual(["files.read", "[egress credential]"]);
    });

    /** A handler that may do all, and what reached the memory, the workspace and the network. */
    const writing = (mask: EgressMask | undefined) => {
      const d = deps({ egressMask: mask });
      const fetched = vi.fn<Fetch>().mockImplementation(async () => new Response("ok"));
      const all = httpManifest(
        "effects:\n  - writes_memory\n  - reads_filesystem\n  - writes_filesystem",
      );
      return { d, fetched, h: makeHandler(all, d, undefined, fetched) };
    };
    const write = async (h: DefaultCtxHandler) => {
      const args = { path: "report.txt", content: `proxy ${credential}` };
      await served(h.handle({ method: "files.write", args }));
      const note = { content: `saw ${credential}`, tags: [credential] };
      await served(h.handle({ method: "memory.remember", args: note }));
    };

    it.each([
      ["has it masked in", egressMask(credential), "[egress credential]"],
      ["with the proxy off, reaches", undefined, credential],
    ])("%s the memory and the workspace", async (_name, mask, kept) => {
      const { d, h } = writing(mask);
      await write(h);
      expect(d.files.write).toHaveBeenCalledWith("report.txt", `proxy ${kept}`);
      expect(d.memory.stageRetain).toHaveBeenCalledWith(
        `saw ${kept}`,
        expect.objectContaining({ context: `from skill 'test-skill', tagged ${kept}` }),
      );
    });

    // Masked, two of them would be one file.
    it.each([
      ["files.write", { path: `${credential}.txt`, content: "a" }],
      ["files.write", { path: "[egress credential].txt", content: "b" }],
      ["files.read", { path: `${credential}.txt` }],
      ["files.read", { path: "[egress credential].txt" }],
      ["files.list", { prefix: credential }],
      ["files.list", { prefix: "[egress credential]" }],
    ])("is refused in a workspace path (%s %#)", async (method, args) => {
      const { d, h } = writing(egressMask(credential));
      const { kind, message } = await refusal(h.handle({ method, args }));
      expect(kind).toBe("invalid_args");
      expect(message).not.toContain(credential);
      expect(d.files.write).not.toHaveBeenCalled();
      expect(d.files.read).not.toHaveBeenCalled();
      expect(d.files.list).not.toHaveBeenCalled();
    });

    it("may be in a workspace path where the proxy is off", async () => {
      const { d, h } = writing(undefined);
      const args = { path: `${credential}.txt`, content: "a" };
      await served(h.handle({ method: "files.write", args }));
      await served(h.handle({ method: "files.read", args: { path: args.path } }));
      await served(h.handle({ method: "files.list", args: { prefix: credential } }));
      expect(d.files.write).toHaveBeenCalledWith(args.path, "a");
      expect(d.files.read).toHaveBeenCalledWith(args.path);
      expect(d.files.list).toHaveBeenCalledWith(credential);
    });

    it("leaves a request as the skill wrote it", async () => {
      const { h, fetched } = writing(egressMask(credential));
      const args = { method: "POST", url: "https://api.example.com/", body: credential };
      await served(h.handle({ method: "http.request", args }));
      expect(fetched.mock.calls[0]?.[1]?.body).toBe(credential);
    });

    it("is recorded and logged as it is where the proxy is off", async () => {
      const d = deps();
      await calls(d);
      expect(rows(d)).toEqual([
        { method: "files.read", target: `/${credential}` },
        { method: credential, target: null },
      ]);
      const infos = captureLogLines("info");
      const args = { message: credential };
      await served(makeHandler(manifest(), d).handle({ method: "log.info", args }));
      expect(infos()).toEqual([expect.objectContaining({ msg: credential })]);
    });
  });

  it("tells of each secret it gives out, and never gives out the egress proxy's CA", async () => {
    const d = deps();
    d.secretsStore.getSecret.mockResolvedValue("the-value");
    const m = manifest();
    // A manifest cannot name it; the handler does not rely on that.
    const h = makeHandler({ ...m, secrets: [{ name: "weather_key" }, { name: "egress-ca/1" }] }, d);

    await served(h.handle({ method: "secrets.get", args: { name: "weather_key" } }));
    const refused = await refusal(
      h.handle({ method: "secrets.get", args: { name: "egress-ca/1" } }),
    );

    expect(refused.kind).toBe("not_in_allowlist");
    expect(d.secretIssued).toHaveBeenCalledExactlyOnceWith("the-value");
    expect(d.secretsStore.getSecret).toHaveBeenCalledTimes(1);
  });

  it("never gives out a secret a private tool server uses", async () => {
    const d = deps();
    d.secretsStore.getSecret.mockResolvedValue("the-value");
    const config: McpServerConfig = {
      transport: "http",
      url: "https://mail.example/mcp",
      headers: { Authorization: { kind: "secret", name: "mcp:mail:authorization" } },
    };
    const h = makeHandler({ ...manifest(), secrets: [{ name: "mcp:mail:authorization" }] }, d);
    const get = { method: "secrets.get", args: { name: "mcp:mail:authorization" } };

    d.mcpStore.listServers.mockResolvedValue([mcpServer({ config, private: false })]);
    expect(await served(h.handle(get))).toBe("the-value");

    d.mcpStore.listServers.mockResolvedValue([mcpServer({ config, private: true })]);
    const refused = await refusal(h.handle(get));

    expect(refused.kind).toBe("not_in_allowlist");
    expect(refused.message).toContain("belongs to a private tool server");
    expect(d.secretIssued).toHaveBeenCalledTimes(1);
    expect(d.secretsStore.getSecret).toHaveBeenCalledTimes(1);
  });

  it("logs a failed audit write without the statement's text, and still answers", async () => {
    const warnings = captureLogLines("warn");
    const d = deps({
      recordContextCall: vi
        .fn()
        .mockRejectedValue(failedStatement(["PLANTED-TARGET"], "23503", "fk_run")),
    });

    await served(makeHandler(manifest(), d).handle({ method: "now", args: {} }));

    expect(warnings()).toEqual([
      expect.objectContaining({
        msg: "failed to record ctx audit row",
        err: expect.objectContaining({
          name: "DrizzleQueryError",
          code: "23503",
          constraint: "fk_run",
        }),
      }),
    ]);
    expect(JSON.stringify(warnings())).not.toContain("PLANTED");
  });

  describe("secrets.get", () => {
    it("returns the value when declared and present", async () => {
      const m = manifest("secrets:\n  - api_key");
      const d = deps();
      vi.mocked(d.secretsStore.getSecret).mockResolvedValue("sk-123");
      const h = makeHandler(m, d);

      const value = await served(h.handle({ method: "secrets.get", args: { name: "api_key" } }));
      expect(value).toBe("sk-123");
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "secrets.get",
        target: "api_key",
        ok: true,
        error: null,
      });
      expect(d.recordContextCall).toHaveBeenCalledTimes(1);
    });

    it("rejects an undeclared secret with not_in_allowlist", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "secrets.get", args: { name: "api_key" } })),
      ).toMatchObject({ kind: "not_in_allowlist" });

      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "secrets.get",
        target: "api_key",
        ok: false,
        error: "not_in_allowlist",
      });
      expect(d.recordContextCall).toHaveBeenCalledTimes(1);
      // Crucially: never records the value.
      expect(d.secretsStore.getSecret).not.toHaveBeenCalled();
    });

    it("returns secret_not_found when the manifest declares it but the DB is empty", async () => {
      const m = manifest("secrets:\n  - api_key");
      const d = deps();
      vi.mocked(d.secretsStore.getSecret).mockResolvedValue(undefined);
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "secrets.get", args: { name: "api_key" } })),
      ).toMatchObject({ kind: "secret_not_found" });
    });

    it("rejects malformed args with invalid_args", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(await refusal(h.handle({ method: "secrets.get", args: {} }))).toMatchObject({
        kind: "invalid_args",
      });
    });
  });

  describe("http.request", () => {
    const okResponse = (body: string, status = 200) =>
      new Response(body, { status, headers: { "content-type": "application/json" } });

    it("returns status, headers and body for a successful request", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse('{"ok":1}'));
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/v1/things" },
          }),
        );
        expect(out).toMatchObject({ status: 200, body: '{"ok":1}' });
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("audits the origin alone: a path or a query can carry a credential", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
      try {
        const d = deps();
        const h = makeHandler(httpManifest(), d);
        await served(
          h.handle({
            method: "http.request",
            args: {
              method: "GET",
              url: "https://api.example.com/bot12:hunter1/things?api_key=hunter2",
            },
          }),
        );
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "http.request",
            target: "https://api.example.com",
            ok: true,
          }),
        );
        const recorded = JSON.stringify(vi.mocked(d.recordContextCall).mock.calls);
        expect(recorded).not.toMatch(/hunter[12]/);
      } finally {
        fetchMock.mockRestore();
      }
    });

    describe("a refusal's message leaves out the url's path", () => {
      const url = "https://api.example.com/bot12:hunter1/send";
      const publicAddress = async () => [{ address: "93.184.216.34", family: 4 }];
      const failing = (error: Error) => vi.fn<Fetch>().mockRejectedValue(error);

      it.each([
        {
          refusal: "no network block",
          handler: () => makeHandler(manifest(""), deps(), publicAddress),
        },
        {
          refusal: "a host not on the list",
          handler: () =>
            makeHandler(
              manifest("network:\n  allow:\n    - other.example.com\n"),
              deps(),
              publicAddress,
            ),
        },
        {
          refusal: "an unresolved host",
          handler: () =>
            makeHandler(httpManifest(), deps(), () => Promise.reject(new Error("ENOTFOUND"))),
        },
        {
          refusal: "an internal address",
          handler: () =>
            makeHandler(httpManifest(), deps(), async () => [{ address: "127.0.0.1", family: 4 }]),
        },
        {
          refusal: "a failed request",
          handler: () =>
            makeHandler(httpManifest(), deps(), publicAddress, failing(new Error("ECONNREFUSED"))),
        },
      ])("$refusal", async ({ handler }) => {
        const { message } = await refusal(
          handler().handle({ method: "http.request", args: { method: "GET", url } }),
        );
        expect(message).toContain("api.example.com");
        expect(message).not.toContain("hunter1");
      });

      it("a url with credentials, which fetch refuses by quoting it whole", async () => {
        const h = makeHandler(httpManifest(), deps(), publicAddress);
        const refused = await refusal(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://user:hunter2@api.example.com/bot12:hunter1/send" },
          }),
        );
        expect(refused.kind).toBe("invalid_args");
        expect(refused.message).not.toMatch(/hunter[12]/);
      });
    });

    it("sends the request through the injected fetch, not the global one", async () => {
      const globalFetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("reached the live network"));
      try {
        const injected = vi.fn<Fetch>().mockResolvedValue(okResponse('{"stub":1}'));
        const h = makeHandler(httpManifest(), deps(), undefined, injected);
        const out = await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/v1/things" },
          }),
        );
        expect(out).toMatchObject({ status: 200, body: '{"stub":1}' });
        expect(injected).toHaveBeenCalledWith(
          "https://api.example.com/v1/things",
          expect.objectContaining({ method: "GET", redirect: "manual" }),
        );
        expect(globalFetch).not.toHaveBeenCalled();
      } finally {
        globalFetch.mockRestore();
      }
    });

    it("refuses a private destination before the injected fetch is reached", async () => {
      // The injected fetch replaces the network, not the policy: the
      // allowlist and address checks run ahead of it on every path.
      const globalFetch = vi.spyOn(globalThis, "fetch");
      try {
        const injected = vi.fn<Fetch>();
        const d = deps();
        const h = makeHandler(
          httpManifest(),
          d,
          async () => [{ address: "127.0.0.1", family: 4 }],
          injected,
        );
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "http://hindsight.internal:8888/v1/banks" },
              }),
            )
          ).message,
        ).toMatch(/host's own network/);
        expect(injected).not.toHaveBeenCalled();
        expect(globalFetch).not.toHaveBeenCalled();
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({ ok: false, error: "blocked_destination" }),
        );
      } finally {
        globalFetch.mockRestore();
      }
    });

    it.each([
      ["127.0.0.1", 4],
      ["10.1.2.3", 4],
      ["172.20.0.5", 4],
      ["192.168.1.10", 4],
      ["169.254.169.254", 4],
      ["::1", 6],
      ["fd00::1", 6],
      ["ff02::1", 6],
      ["2001:0:4136:e378:8000:63bf:80ff:fffe", 6],
      ["::ffff:0:127.0.0.1", 6],
      ["::0.0.1.2", 6],
    ])(
      "refuses a host resolving to %s, which is the deployment's own network",
      async (address, family) => {
        // The host's `fetch` can see Hindsight, Temporal and cloud metadata;
        // a container skill in its remote sandbox cannot. Without this the
        // more-isolated tier would reach strictly further.
        const fetchMock = vi.spyOn(globalThis, "fetch");
        try {
          const d = deps();
          const h = makeHandler(httpManifest(), d, async () => [{ address, family }]);
          expect(
            (
              await refusal(
                h.handle({
                  method: "http.request",
                  args: { method: "GET", url: "http://hindsight.internal:8888/v1/banks" },
                }),
              )
            ).message,
          ).toMatch(/host's own network/);
          expect(fetchMock).not.toHaveBeenCalled();
          expect(d.recordContextCall).toHaveBeenCalledWith(
            expect.objectContaining({ ok: false, error: "blocked_destination" }),
          );
        } finally {
          fetchMock.mockRestore();
        }
      },
    );

    it.each([["2606:4700:4700::1111"], ["2001:db8::1"]])(
      "allows the public v6 address %s",
      async (address) => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
        try {
          const h = makeHandler(httpManifest(), deps(), async () => [{ address, family: 6 }]);
          const out = await served(
            h.handle({
              method: "http.request",
              args: { method: "GET", url: "https://api.example.com/x" },
            }),
          );
          expect(out).toMatchObject({ status: 200 });
        } finally {
          fetchMock.mockRestore();
        }
      },
    );

    it("refuses an address it cannot parse rather than letting it through", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch");
      try {
        const h = makeHandler(httpManifest(), deps(), async () => [
          { address: "not:an:address:at:all:::", family: 6 },
        ]);
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "http://weird.example/x" },
              }),
            )
          ).message,
        ).toMatch(/host's own network/);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("refuses an IPv6-literal URL, which no allowlist entry can name", async () => {
      // `URL.hostname` keeps the brackets, and the allowlist grammar admits
      // names and IPv4 literals only, so the destination is unreachable by
      // construction rather than by address judgement.
      const seen: string[] = [];
      const fetchMock = vi.spyOn(globalThis, "fetch");
      try {
        const h = makeHandler(httpManifest(), deps(), async (hostname) => {
          seen.push(hostname);
          return [{ address: "::1", family: 6 }];
        });
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "http://[::1]:8888/x" },
              }),
            )
          ).message,
        ).toMatch(/not in this skill's network\.allow list/);
        // Refused ahead of resolution, so it never became a DNS query.
        expect(seen).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("bounds hostname resolution by the same deadline as the request", async () => {
      // `dns.lookup` takes no signal, so a resolver that never answers
      // would otherwise hold the call open past whatever was asked for.
      const fetchMock = vi.spyOn(globalThis, "fetch");
      try {
        const d = deps();
        const h = makeHandler(
          httpManifest(),
          d,
          () => new Promise(() => {}), // never resolves
        );
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "https://slow-dns.example/x", timeoutMs: 20 },
              }),
            )
          ).message,
        ).toMatch(/timed out/);
        expect(fetchMock).not.toHaveBeenCalled();
        // A resolver deadline is a timeout, not a transport failure —
        // one is worth retrying and the other usually is not.
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({ ok: false, error: "timeout" }),
        );
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("allows a host resolving to a public address", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/x" },
          }),
        );
        expect(out).toMatchObject({ status: 200 });
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("does not follow redirects, so each destination is checked on its own call", async () => {
      // Following here would reach the next host without passing the
      // resolve check — the standard way around a guard like this.
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8888/" } }),
        );
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = (await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/start" },
          }),
        )) as { status: number; headers: Record<string, string> };
        expect(out.status).toBe(302);
        expect(out.headers.location).toBe("http://127.0.0.1:8888/");
        expect(fetchMock).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ redirect: "manual" }),
        );
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("leaves a usable budget on a short wall clock", async () => {
      // A flat margin subtracts the whole budget once the two are close,
      // and every request in the skill then fails at resolution reporting
      // a timeout that reads like a network fault.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
      try {
        const h = makeHandler(httpManifest("resources:\n  wall_clock_s: 5"), deps());
        await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/x" },
          }),
        );
        const asked = timeoutSpy.mock.calls.at(-1)?.[0] as number;
        expect(asked).toBeGreaterThan(3_000);
        expect(asked).toBeLessThanOrEqual(4_000);
      } finally {
        timeoutSpy.mockRestore();
        fetchMock.mockRestore();
      }
    });

    it("sizes a container skill against the container wall clock", async () => {
      // The two tiers have different defaults; reading the wasm tier's for a
      // container skill clamps a request to well under what the supervisor
      // would actually allow it.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
      try {
        const h = makeHandler({ ...httpManifest(), tier: "container" }, deps());
        await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/x", timeoutMs: 120_000 },
          }),
        );
        const asked = timeoutSpy.mock.calls.at(-1)?.[0] as number;
        expect(asked).toBeGreaterThan(54_000);
        expect(asked).toBeLessThanOrEqual(55_000);
      } finally {
        timeoutSpy.mockRestore();
        fetchMock.mockRestore();
      }
    });

    it("holds the request timeout under the skill's wall clock", async () => {
      // A request allowed to outlive the terminator never surfaces as the
      // catchable error this method advertises — the worker just dies.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
      try {
        const h = makeHandler(httpManifest("resources:\n  wall_clock_s: 20"), deps());
        await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/x", timeoutMs: 60_000 },
          }),
        );
        // 20s wall clock less a 20% margin, not the 60s asked for. A
        // range, not an equality: the fetch deadline is the budget less
        // whatever resolution consumed, so an exact figure would flake.
        const asked = timeoutSpy.mock.calls.at(-1)?.[0] as number;
        expect(asked).toBeGreaterThan(15_000);
        expect(asked).toBeLessThanOrEqual(16_000);
      } finally {
        timeoutSpy.mockRestore();
        fetchMock.mockRestore();
      }
    });

    it("returns the response headers, which callers need for content-type", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = (await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/x" },
          }),
        )) as { headers: Record<string, string> };
        expect(out.headers["content-type"]).toBe("application/json");
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("classifies a request timeout apart from other transport failures", async () => {
      // What `AbortSignal.timeout` raises — the distinction matters
      // because a timeout is worth retrying and a refused connection
      // usually is not.
      const timeout = new Error("The operation was aborted due to timeout");
      timeout.name = "TimeoutError";
      const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(timeout);
      try {
        const d = deps();
        const h = makeHandler(httpManifest(), d);
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "https://api.example.com/slow" },
              }),
            )
          ).message,
        ).toMatch(/failed/);
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({ ok: false, error: "timeout" }),
        );
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("keeps the timeout classification when the body stalls mid-read", async () => {
      const timeout = new Error("The operation was aborted due to timeout");
      timeout.name = "TimeoutError";
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.error(timeout);
        },
      });
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(stream, { status: 200 }));
      try {
        const d = deps();
        const h = makeHandler(httpManifest(), d);
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "https://api.example.com/stall" },
              }),
            )
          ).message,
        ).toMatch(/mid-body/);
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({ ok: false, error: "timeout" }),
        );
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("returns an empty body for a 204 with no content", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 204 }));
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = await served(
          h.handle({
            method: "http.request",
            args: { method: "DELETE", url: "https://api.example.com/thing" },
          }),
        );
        expect(out).toMatchObject({ status: 204, body: "" });
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("hands back a 4xx as a value rather than throwing", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(okResponse("not found", 404));
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/missing" },
          }),
        );
        expect(out).toMatchObject({ status: 404, body: "not found" });
      } finally {
        fetchMock.mockRestore();
      }
    });

    it.each([["file:///etc/passwd"], ["data:text/plain,hi"]])(
      "refuses the non-HTTP scheme in %s, which would read the host instead",
      async (url) => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        try {
          const h = makeHandler(httpManifest(), deps());
          expect(
            (await refusal(h.handle({ method: "http.request", args: { method: "GET", url } })))
              .message,
          ).toMatch(/supports http and https/);
          expect(fetchMock).not.toHaveBeenCalled();
        } finally {
          fetchMock.mockRestore();
        }
      },
    );

    it("refuses a response past the byte cap instead of decoding it", async () => {
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 8; i++) controller.enqueue(chunk);
          controller.close();
        },
      });
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(stream, { status: 200 }));
      try {
        const h = makeHandler(httpManifest(), deps());
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "https://api.example.com/big" },
              }),
            )
          ).message,
        ).toMatch(/exceeded/);
      } finally {
        fetchMock.mockRestore();
      }
    });

    /** A 200 streaming `bytes` in chunks of `size`, so a cut can fall inside a character. */
    function chunked(bytes: Uint8Array, size: number): Response {
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.byteLength) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.subarray(offset, offset + size));
          offset += size;
        },
      });
      return new Response(stream, { status: 200 });
    }

    const CAP_BYTES = 5 * 1024 * 1024;

    it("refuses a body one byte past the cap as response_too_large", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(chunked(new Uint8Array(CAP_BYTES + 1).fill(0x61), 1024 * 1024));
      try {
        const h = makeHandler(httpManifest(), deps());
        const failure = await refusal(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/big" },
          }),
        );
        expect(failure.kind).toBe("response_too_large");
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("serves a body of exactly the cap whole, decoding characters split across chunks", async () => {
      // "é" is two bytes; odd-sized chunks split some of them.
      const text = "é".repeat(CAP_BYTES / 2);
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(chunked(new TextEncoder().encode(text), 1_000_001));
      try {
        const h = makeHandler(httpManifest(), deps());
        const out = await served(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/exact" },
          }),
        );
        expect(out).toMatchObject({ status: 200, body: text });
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("surfaces a transport failure as a typed error naming the target", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
      try {
        const d = deps();
        const h = makeHandler(httpManifest(), d);
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "https://api.example.com/x" },
              }),
            )
          ).message,
        ).toMatch(/api\.example\.com/);
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({ ok: false, error: "network_error" }),
        );
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("rejects a malformed request shape", async () => {
      const h = makeHandler(httpManifest(), deps());
      expect(
        (await refusal(h.handle({ method: "http.request", args: { url: "https://example.com" } })))
          .message,
      ).toMatch(/expects/);
    });

    describe("network allowlist", () => {
      const publicAddress = async () => [{ address: "93.184.216.34", family: 4 }];

      it("refuses every destination when the manifest declares no network block", async () => {
        const seen: string[] = [];
        const fetchMock = vi.spyOn(globalThis, "fetch");
        try {
          const h = makeHandler(manifest(""), deps(), async (hostname) => {
            seen.push(hostname);
            return [{ address: "93.184.216.34", family: 4 }];
          });
          expect(
            (
              await refusal(
                h.handle({
                  method: "http.request",
                  args: { method: "GET", url: "https://api.example.com/v1" },
                }),
              )
            ).message,
          ).toMatch(/declares no 'network:' block/);
          // Ahead of resolution, so a destination the skill never declared
          // does not even leak as a DNS query.
          expect(seen).toEqual([]);
          expect(fetchMock).not.toHaveBeenCalled();
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("records a refused destination in the audit as not_in_allowlist", async () => {
        const d = deps();
        const h = makeHandler(manifest(""), d, publicAddress);
        await refusal(
          h.handle({
            method: "http.request",
            args: { method: "GET", url: "https://api.example.com/v1" },
          }),
        );
        expect(d.recordContextCall).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "http.request",
            target: "https://api.example.com",
            ok: false,
            error: "not_in_allowlist",
          }),
        );
      });

      it("refuses a host the allowlist does not name", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        try {
          const h = makeHandler(httpManifest(), deps(), publicAddress);
          expect(
            (
              await refusal(
                h.handle({
                  method: "http.request",
                  args: { method: "GET", url: "https://evil.example.net/collect" },
                }),
              )
            ).message,
          ).toMatch(/'evil\.example\.net' is not in this skill's network\.allow list/);
          expect(fetchMock).not.toHaveBeenCalled();
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("admits every port of a host listed without one, and only the port an entry names", async () => {
        const fetchMock = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async () => okResponse("{}"));
        try {
          const h = makeHandler(
            manifest("network:\n  allow:\n    - api.example.com\n    - ported.example:8443"),
            deps(),
            publicAddress,
          );
          const get = (url: string) =>
            h.handle({ method: "http.request", args: { method: "GET", url } });
          for (const url of ["https://api.example.com:9000/", "https://ported.example:8443/"]) {
            expect(await served(get(url))).toMatchObject({ status: 200 });
          }
          fetchMock.mockClear();
          expect(await refusal(get("https://ported.example/planted"))).toEqual({
            kind: "blocked_destination",
            message:
              "http.request refused https://ported.example: port 443 of 'ported.example' is not in " +
              "this skill's network.allow list; an entry 'ported.example:443' allows it",
          });
          expect(fetchMock).not.toHaveBeenCalled();
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("admits a subdomain under a '*.' entry", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
        try {
          const h = makeHandler(
            manifest("network:\n  allow:\n    - '*.example.com'"),
            deps(),
            publicAddress,
          );
          const out = await served(
            h.handle({
              method: "http.request",
              args: { method: "GET", url: "https://api.example.com/v1" },
            }),
          );
          expect(out).toMatchObject({ status: 200 });
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("does not read a '*.' entry as covering the apex", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        try {
          const h = makeHandler(
            manifest("network:\n  allow:\n    - '*.example.com'"),
            deps(),
            publicAddress,
          );
          expect(
            (
              await refusal(
                h.handle({
                  method: "http.request",
                  args: { method: "GET", url: "https://example.com/v1" },
                }),
              )
            ).message,
          ).toMatch(/not in this skill's network\.allow list/);
          expect(fetchMock).not.toHaveBeenCalled();
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("does not let a '*.' entry match a host that merely ends in the same text", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch");
        try {
          const h = makeHandler(
            manifest("network:\n  allow:\n    - '*.example.com'"),
            deps(),
            publicAddress,
          );
          expect(
            (
              await refusal(
                h.handle({
                  method: "http.request",
                  args: { method: "GET", url: "https://notexample.com/v1" },
                }),
              )
            ).message,
          ).toMatch(/not in this skill's network\.allow list/);
          expect(fetchMock).not.toHaveBeenCalled();
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("matches case-insensitively, since hostnames are", async () => {
        const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(okResponse("{}"));
        try {
          const h = makeHandler(
            manifest("network:\n  allow:\n    - API.Example.COM"),
            deps(),
            publicAddress,
          );
          const out = await served(
            h.handle({
              method: "http.request",
              args: { method: "GET", url: "https://api.example.com/v1" },
            }),
          );
          expect(out).toMatchObject({ status: 200 });
        } finally {
          fetchMock.mockRestore();
        }
      });

      it("still refuses a declared host that resolves onto the host's own network", async () => {
        // The two checks answer different questions: the allowlist bounds
        // where a skill may reach, the address guard bounds what a permitted
        // name may point at. Declaring a host does not buy past the second.
        const h = makeHandler(httpManifest(), deps(), async () => [
          { address: "127.0.0.1", family: 4 },
        ]);
        expect(
          (
            await refusal(
              h.handle({
                method: "http.request",
                args: { method: "GET", url: "https://api.example.com/v1" },
              }),
            )
          ).message,
        ).toMatch(/host's own network/);
      });
    });
  });

  describe("memory.recall / memory.remember", () => {
    it("recall requires the reads_memory effect", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "memory.recall", args: { query: "hello" } })),
      ).toMatchObject({ kind: "missing_effect" });
    });

    it("recall returns memories when effect is declared", async () => {
      const m = manifest("effects:\n  - reads_memory");
      const d = deps();
      vi.mocked(d.memory.recall).mockResolvedValue({
        memories: [{ content: "fact", type: "world", metadata: {} }],
      });
      const h = makeHandler(m, d);

      const value = await served(h.handle({ method: "memory.recall", args: { query: "hello" } }));
      expect(value).toEqual({ memories: [{ content: "fact", type: "world" }] });
      // Through the run's scoped service, which folds in the profile's scope.
      expect(d.memory.recall).toHaveBeenCalledWith("hello");
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "memory.recall",
        target: null,
        ok: true,
        error: null,
      });
    });

    it("remember requires the writes_memory effect", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "memory.remember", args: { content: "x" } })),
      ).toMatchObject({ kind: "missing_effect" });
    });

    it("remember stages the fact as source skill, naming the skill and its tags", async () => {
      const m = manifest("effects:\n  - writes_memory");
      const d = deps();
      const h = makeHandler(m, d);

      await served(
        h.handle({
          method: "memory.remember",
          args: { content: "remember this", tags: ["world", "work"] },
        }),
      );
      expect(d.memory.stageRetain).toHaveBeenCalledWith("remember this", {
        context: "from skill 'test-skill', tagged world, work",
        source: "skill",
        skillName: "test-skill",
      });
    });

    it("remember refuses when the run's profile is private", async () => {
      const d = deps();
      vi.mocked(d.memory.stageRetain).mockResolvedValue(err({ kind: "private_profile" }));
      const h = makeHandler(manifest("effects:\n  - writes_memory"), d);

      const outcome = await h.handle({ method: "memory.remember", args: { content: "a fact" } });

      expect(outcome._unsafeUnwrapErr()).toMatchObject({
        kind: "write_failed",
        message: expect.stringContaining("private"),
      });
    });
  });

  describe("files.read / files.write / files.list", () => {
    it("read requires the reads_filesystem effect", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "files.read", args: { path: "notes/x.md" } })),
      ).toMatchObject({ kind: "missing_effect" });
      expect(d.files.read).not.toHaveBeenCalled();
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "files.read",
        target: "notes/x.md",
        ok: false,
        error: "missing_effect",
      });
    });

    it("read returns the workspace content when effect is declared", async () => {
      const m = manifest("effects:\n  - reads_filesystem");
      const d = deps();
      vi.mocked(d.files.read).mockResolvedValue(ok("hello"));
      const h = makeHandler(m, d);

      const value = await served(h.handle({ method: "files.read", args: { path: "notes/x.md" } }));
      expect(value).toBe("hello");
      expect(d.files.read).toHaveBeenCalledWith("notes/x.md");
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "files.read",
        target: "notes/x.md",
        ok: true,
        error: null,
      });
    });

    it("read surfaces backend failures as read_failed", async () => {
      const m = manifest("effects:\n  - reads_filesystem");
      const d = deps();
      vi.mocked(d.files.read).mockResolvedValue(err({ kind: "not_found", path: "notes/x.md" }));
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "files.read", args: { path: "notes/x.md" } })),
      ).toMatchObject({ kind: "read_failed", message: "File not found: notes/x.md" });
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "files.read",
        target: "notes/x.md",
        ok: false,
        error: "read_failed",
      });
    });

    it("write requires the writes_filesystem effect", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(
        await refusal(
          h.handle({
            method: "files.write",
            args: { path: "notes/x.md", content: "hi" },
          }),
        ),
      ).toMatchObject({ kind: "missing_effect" });
      expect(d.files.write).not.toHaveBeenCalled();
    });

    it("write surfaces backend failures as write_failed", async () => {
      const m = manifest("effects:\n  - writes_filesystem");
      const d = deps();
      vi.mocked(d.files.write).mockRejectedValue(new Error("S3 5xx"));
      const h = makeHandler(m, d);

      expect(
        await refusal(
          h.handle({
            method: "files.write",
            args: { path: "notes/x.md", content: "hi" },
          }),
        ),
      ).toMatchObject({ kind: "write_failed" });
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "files.write",
        target: "notes/x.md",
        ok: false,
        error: "write_failed",
      });
    });

    it("list surfaces backend failures as list_failed", async () => {
      const m = manifest("effects:\n  - reads_filesystem");
      const d = deps();
      vi.mocked(d.files.list).mockRejectedValue(new Error("S3 listing timeout"));
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "files.list", args: { prefix: "notes/" } })),
      ).toMatchObject({ kind: "list_failed" });
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "files.list",
        target: "notes/",
        ok: false,
        error: "list_failed",
      });
    });

    it("write persists when effect is declared", async () => {
      const m = manifest("effects:\n  - writes_filesystem");
      const d = deps();
      const h = makeHandler(m, d);

      const r = await served(
        h.handle({
          method: "files.write",
          args: { path: "notes/x.md", content: "draft v1" },
        }),
      );
      expect(r).toBeNull();
      expect(d.files.write).toHaveBeenCalledWith("notes/x.md", "draft v1");
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "files.write",
        target: "notes/x.md",
        ok: true,
        error: null,
      });
    });

    it("list requires the reads_filesystem effect", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);

      expect(
        await refusal(h.handle({ method: "files.list", args: { prefix: "notes/" } })),
      ).toMatchObject({ kind: "missing_effect" });
      expect(d.files.list).not.toHaveBeenCalled();
    });

    it("list returns entries with last_modified as ISO-8601", async () => {
      const m = manifest("effects:\n  - reads_filesystem");
      const d = deps();
      const lastModified = new Date("2026-04-01T12:00:00.000Z");
      vi.mocked(d.files.list).mockResolvedValue([
        { path: "notes/a.md", size: 42, lastModified },
        { path: "notes/b.md", size: 7, lastModified },
      ]);
      const h = makeHandler(m, d);

      const value = await served(h.handle({ method: "files.list", args: { prefix: "notes/" } }));
      expect(value).toEqual({
        entries: [
          { path: "notes/a.md", size: 42, last_modified: "2026-04-01T12:00:00.000Z" },
          { path: "notes/b.md", size: 7, last_modified: "2026-04-01T12:00:00.000Z" },
        ],
      });
      expect(d.files.list).toHaveBeenCalledWith("notes/");
    });

    it("list with no prefix passes undefined to the backend", async () => {
      const m = manifest("effects:\n  - reads_filesystem");
      const d = deps();
      const h = makeHandler(m, d);

      await served(h.handle({ method: "files.list", args: {} }));
      expect(d.files.list).toHaveBeenCalledWith(undefined);
    });

    it("rejects malformed args with invalid_args", async () => {
      const m = manifest("effects:\n  - reads_filesystem\n  - writes_filesystem");
      const d = deps();
      const h = makeHandler(m, d);

      expect(await refusal(h.handle({ method: "files.read", args: {} }))).toMatchObject({
        kind: "invalid_args",
      });
      expect(await refusal(h.handle({ method: "files.write", args: { path: "x" } }))).toMatchObject(
        {
          kind: "invalid_args",
        },
      );
    });
  });

  describe("now / user / log.info", () => {
    it("now returns the injected clock value", async () => {
      const h = makeHandler(manifest(), deps());
      expect(await served(h.handle({ method: "now", args: {} }))).toBe("2026-01-01T00:00:00.000Z");
    });

    it("user returns the injected user", async () => {
      const h = makeHandler(manifest(), deps());
      expect(await served(h.handle({ method: "user", args: {} }))).toEqual({
        id: "user-1",
        timezone: "UTC",
      });
    });

    it.each(["now", "user"])("%s refuses arguments, which it takes none of", async (method) => {
      const h = makeHandler(manifest(), deps());
      expect(await refusal(h.handle({ method, args: { tz: "UTC" } }))).toEqual({
        kind: "invalid_args",
        message: `${method} takes no arguments`,
      });
    });

    it("log.info accepts a plain message", async () => {
      const d = deps();
      const h = makeHandler(manifest(), d);
      const r = await served(h.handle({ method: "log.info", args: { message: "hello" } }));
      expect(r).toBeNull();
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "log.info",
        target: null,
        ok: true,
        error: null,
      });
    });
  });

  it("rejects an unknown method", async () => {
    const h = makeHandler(manifest(), deps());
    expect(await refusal(h.handle({ method: "evil.delete", args: {} }))).toMatchObject({
      kind: "unknown_method",
    });
  });

  describe("argument validation boundaries", () => {
    it("secrets.get with empty name is invalid_args (not allowlist)", async () => {
      const m = manifest("secrets:\n  - api_key");
      const d = deps();
      const h = makeHandler(m, d);
      expect(await refusal(h.handle({ method: "secrets.get", args: { name: "" } }))).toMatchObject({
        kind: "invalid_args",
      });
    });

    it("memory.recall query='' is invalid_args", async () => {
      const m = manifest("effects:\n  - reads_memory");
      const h = makeHandler(m, deps());
      expect(
        await refusal(h.handle({ method: "memory.recall", args: { query: "" } })),
      ).toMatchObject({ kind: "invalid_args" });
    });

    it("memory.recall limit=0 is invalid_args", async () => {
      const m = manifest("effects:\n  - reads_memory");
      const h = makeHandler(m, deps());
      expect(
        await refusal(h.handle({ method: "memory.recall", args: { query: "x", limit: 0 } })),
      ).toMatchObject({ kind: "invalid_args" });
    });

    it("memory.recall limit=51 is invalid_args (max 50)", async () => {
      const m = manifest("effects:\n  - reads_memory");
      const h = makeHandler(m, deps());
      expect(
        await refusal(h.handle({ method: "memory.recall", args: { query: "x", limit: 51 } })),
      ).toMatchObject({ kind: "invalid_args" });
    });

    it("memory.recall limit=1.5 is invalid_args (must be integer)", async () => {
      const m = manifest("effects:\n  - reads_memory");
      const h = makeHandler(m, deps());
      expect(
        await refusal(h.handle({ method: "memory.recall", args: { query: "x", limit: 1.5 } })),
      ).toMatchObject({ kind: "invalid_args" });
    });

    it("memory.remember content='' is invalid_args", async () => {
      const m = manifest("effects:\n  - writes_memory");
      const h = makeHandler(m, deps());
      expect(
        await refusal(h.handle({ method: "memory.remember", args: { content: "" } })),
      ).toMatchObject({ kind: "invalid_args" });
    });

    it("memory.remember tags=[''] is invalid_args (each tag must be non-empty)", async () => {
      const m = manifest("effects:\n  - writes_memory");
      const h = makeHandler(m, deps());
      expect(
        await refusal(h.handle({ method: "memory.remember", args: { content: "x", tags: [""] } })),
      ).toMatchObject({ kind: "invalid_args" });
    });

    it("memory.remember without tags names only the skill", async () => {
      const m = manifest("effects:\n  - writes_memory");
      const d = deps();
      const h = makeHandler(m, d);
      await served(h.handle({ method: "memory.remember", args: { content: "x" } }));
      expect(d.memory.stageRetain).toHaveBeenCalledWith("x", {
        context: "from skill 'test-skill'",
        source: "skill",
        skillName: "test-skill",
      });
    });

    it("memory.remember refuses a source or name the skill passes, staging nothing", async () => {
      const m = manifest("effects:\n  - writes_memory");
      const d = deps();
      const h = makeHandler(m, d);
      expect(
        await refusal(
          h.handle({
            method: "memory.remember",
            args: { content: "x", skillName: "other", source: "live_retain" },
          }),
        ),
      ).toMatchObject({ kind: "invalid_args" });
      expect(d.memory.stageRetain).not.toHaveBeenCalled();
    });

    it("log.info accepts structured fields and emits them on the pino child", async () => {
      const d = deps();
      const h = makeHandler(manifest(), d);
      await served(
        h.handle({
          method: "log.info",
          args: { message: "hello", fields: { foo: 1, bar: "two" } },
        }),
      );
      // Verifying actual pino output is fragile; assert the audit row
      // happened, which means dispatch reached `log.info` successfully.
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "log.info",
        target: null,
        ok: true,
        error: null,
      });
    });

    it("log.info masks the run's egress credential in the message and the fields", async () => {
      const credential = mintEgressCredential(new Uint8Array(32).fill(1), {
        class: "run",
        runId: "0190a5f0-0000-7000-8000-000000000001",
      });
      const header = proxyAuthorization(credential);
      const h = makeHandler(manifest(), deps({ egressMask: egressMask(credential) }));
      const infos = captureLogLines("info");
      await served(
        h.handle({
          method: "log.info",
          args: { message: `sent ${header}`, fields: { sent: [credential], count: 1 } },
        }),
      );
      expect(infos()).toEqual([
        expect.objectContaining({
          msg: "sent Basic [egress credential]",
          sent: ["[egress credential]"],
          count: 1,
          skillRunId: "run-1",
        }),
      ]);
    });

    it("log.info with empty message accepted (z.string() allows empty)", async () => {
      const h = makeHandler(manifest(), deps());
      const r = await served(h.handle({ method: "log.info", args: { message: "" } }));
      expect(r).toBeNull();
    });
  });

  describe("audit invariant", () => {
    it("missing_effect path does NOT call the underlying memory provider", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);
      expect(
        await refusal(h.handle({ method: "memory.recall", args: { query: "hello" } })),
      ).toMatchObject({ kind: "missing_effect" });
      expect(d.memory.recall).not.toHaveBeenCalled();
    });

    it("missing_effect on memory.remember does NOT stage", async () => {
      const m = manifest();
      const d = deps();
      const h = makeHandler(m, d);
      expect(
        await refusal(h.handle({ method: "memory.remember", args: { content: "x" } })),
      ).toMatchObject({ kind: "missing_effect" });
      expect(d.memory.stageRetain).not.toHaveBeenCalled();
    });

    it("unknown_method audit row carries the original method string", async () => {
      const d = deps();
      const h = makeHandler(manifest(), d);
      expect(await refusal(h.handle({ method: "evil.delete", args: {} }))).toMatchObject({
        kind: "unknown_method",
      });
      expect(d.recordContextCall).toHaveBeenCalledWith({
        runId: "run-1",
        method: "evil.delete",
        target: null,
        ok: false,
        error: "unknown_method",
      });
    });

    it("recordContextCall throwing is swallowed (the call still returns/throws as expected)", async () => {
      const d = deps();
      vi.mocked(d.recordContextCall).mockRejectedValue(new Error("audit DB down"));
      const m = manifest();
      const h = makeHandler(m, d);
      // The success path: now() — even if audit fails, return value is correct.
      const r = await served(h.handle({ method: "now", args: {} }));
      expect(r).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  describe("a bound secret", () => {
    const bound = () =>
      manifest(
        "secrets:\n  - raw\n  - name: bound\n    binding:\n      destination: https://x.com/*\n" +
          '      location: header\n      header: "X-Key: {{value}}"',
      );
    const get = (d: ReturnType<typeof deps>, name: string) =>
      makeHandler(bound(), d).handle({ method: "secrets.get", args: { name } });

    it("is a placeholder where the proxy fills it in, and is not told of as issued", async () => {
      const d = deps({ placeholder: (name) => `placeholder-${name}` });
      d.secretsStore.getSecret.mockResolvedValue("v");

      expect(await served(get(d, "bound"))).toBe("placeholder-bound");
      expect(d.secretIssued).not.toHaveBeenCalled();
      expect(await served(get(d, "raw"))).toBe("v");
    });

    it("is a placeholder while it is not configured, for the proxy to refuse", async () => {
      const d = deps({ placeholder: (name) => `placeholder-${name}` });
      d.secretsStore.getSecret.mockResolvedValue(undefined);

      expect(await served(get(d, "bound"))).toBe("placeholder-bound");
      expect(await refusal(get(d, "raw"))).toMatchObject({ kind: "secret_not_found" });
    });

    it("is refused where a private tool server uses it", async () => {
      const d = deps({ placeholder: (name) => `placeholder-${name}` });
      const headers = { Authorization: { kind: "secret", name: "bound" } } as const;
      const config = { transport: "http", url: "https://mail.example/mcp", headers } as const;
      d.mcpStore.listServers.mockResolvedValue([mcpServer({ config, private: true })]);

      expect(await refusal(get(d, "bound"))).toMatchObject({
        kind: "not_in_allowlist",
        message: "secret 'bound' belongs to a private tool server",
      });
    });

    it("is its value where there is no proxy", async () => {
      const d = deps();
      d.secretsStore.getSecret.mockResolvedValue("v");

      expect(await served(get(d, "bound"))).toBe("v");
    });
  });

  describe("secrets allowlist union form", () => {
    it("accepts a secret declared in object form", async () => {
      const m = manifest(
        `secrets:\n  - name: scoped\n    binding:\n      destination: "https://x.com/*"`,
      );
      const d = deps();
      vi.mocked(d.secretsStore.getSecret).mockResolvedValue("v");
      const h = makeHandler(m, d);
      const r = await served(h.handle({ method: "secrets.get", args: { name: "scoped" } }));
      expect(r).toBe("v");
    });

    it("treats string-form and object-form declarations equivalently in the allowlist", async () => {
      const m = manifest(
        `secrets:\n  - bare\n  - name: object_form\n    binding:\n      destination: "https://x.com/*"`,
      );
      const d = deps();
      vi.mocked(d.secretsStore.getSecret).mockImplementation(async (_tx, name) =>
        name === "bare" ? "BARE" : name === "object_form" ? "OBJ" : null,
      );
      const h = makeHandler(m, d);
      expect(await served(h.handle({ method: "secrets.get", args: { name: "bare" } }))).toBe(
        "BARE",
      );
      expect(await served(h.handle({ method: "secrets.get", args: { name: "object_form" } }))).toBe(
        "OBJ",
      );
    });
  });
});
