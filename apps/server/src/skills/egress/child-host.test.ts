import { type ChildProcess, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { generateCACertificate } from "mockttp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { ServeStore } from "../../serve/store/index.js";
import { everyLimits } from "../../test/egress-limits.js";
import { captureLogLines } from "../../test/log-lines.js";
import type { CtxHttpAnswer } from "../ctx-http.js";
import type { EgressAudit, EgressCompletion } from "./audit.js";
import {
  bundleEgressChild,
  EgressCalls,
  type EgressChildOptions,
  forkEgressChild,
  runOnEgressChild,
} from "./child-host.js";
import { type EgressSubject, mintEgressCredential } from "./credential.js";
import { type EgressListener, runEgressListener } from "./listener.js";
import { probeEgressProxy } from "./probe.js";
import { proxiedCtxHttp } from "./proxied-ctx-http.js";
import type { HeldProxyLock } from "./proxy-lock.js";
import { secretPlaceholder } from "./secret-placement.js";

/** The egress proxy in a real process of its own, in front of a local TLS upstream. */

const KEY = new Uint8Array(32).fill(7);
const RUN = "0190a5f0-0000-7000-8000-000000000001";
const ENTRY = fileURLToPath(new URL("../../test/egress-child-entry.ts", import.meta.url));
const PARENT = fileURLToPath(new URL("../../test/egress-child-parent.ts", import.meta.url));
const START_MS = 20_000;

let ca: { key: string; cert: string };
let upstreamCert: string;
let upstream: Server;
let port: number;
let entry: string;
/** The upstream's open connections, and the paths it was asked for. */
const upstreamSockets = new Set<Socket>();
const asked: string[] = [];

let dir: string;
let socketPath: string;
const children: ChildProcess[] = [];
const closers: Array<() => Promise<void>> = [];

beforeAll(async () => {
  const [own, served] = await Promise.all([
    generateCACertificate({ subject: { commonName: "egress test" } }),
    generateCACertificate({ subject: { commonName: "upstream.test" } }),
  ]);
  ca = own;
  upstreamCert = served.cert;
  upstream = createServer({ key: served.key, cert: served.cert }, (request, response) => {
    asked.push(request.url ?? "");
    if (request.url !== "/hang") response.end("hello");
  });
  upstream.on("connection", (socket: Socket) => {
    upstreamSockets.add(socket);
    socket.once("close", () => upstreamSockets.delete(socket));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  port = (upstream.address() as AddressInfo).port;
  entry = await bundleEgressChild(ENTRY);
}, 60_000);

afterAll(() => {
  upstream.closeAllConnections();
  upstream.close();
});

beforeEach(async () => {
  asked.length = 0;
  dir = await mkdtemp(join(tmpdir(), "egress-"));
  socketPath = join(dir, "proxy.sock");
  await writeFile(join(dir, "upstream.pem"), upstreamCert);
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await Promise.all(children.splice(0).map(ended));
  await rm(dir, { recursive: true, force: true });
});

/** Kills `child` if it runs, and waits until its output is read. */
async function ended(child: ChildProcess): Promise<void> {
  if (child.stdout?.closed && child.stderr?.closed) return;
  const closed = once(child, "close");
  child.kill("SIGKILL");
  await closed;
}

function auditing(over: Partial<EgressAudit> = {}): EgressAudit {
  return {
    begin: async () => "row",
    complete: async () => undefined,
    refused: async () => undefined,
    shadowed: async () => undefined,
    ...over,
  };
}

function optionsWith(over: Partial<EgressChildOptions>): EgressChildOptions {
  return {
    socketPath,
    ca,
    credentialKey: KEY,
    secrets: async () => new Map(),
    gate: { connections: 20, connectionsPerCredential: 10, unauthenticatedMs: 5_000 },
    tunnel: {
      limits: everyLimits({ responseBytes: 100_000, connectionMs: 20_000 }),
      dnsTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
    },
    audit: auditing(),
    admit: async (subject) => ({
      kind: "admitted",
      subject,
      allow: ["upstream.test", "crash.test", "print.test"].map((host) => `${host}:${port}`),
      limits: "run",
      shadow: false,
      bound: [],
    }),
    calls: new EgressCalls(80),
    timing: { startMs: START_MS, callMs: 5_000, stopMs: 5_000 },
    signal: new AbortController().signal,
    ...over,
  };
}

async function forked(): Promise<ChildProcess> {
  const child = await forkEgressChild(entry, socketPath);
  children.push(child);
  return child;
}

async function running(over: Partial<EgressChildOptions> = {}) {
  const child = await forked();
  return { child, proxy: await runOnEgressChild(child, optionsWith(over)) };
}

function send(
  path: string,
  over: { host?: string; signal?: AbortSignal; subject?: EgressSubject } = {},
): Promise<CtxHttpAnswer> {
  return proxiedCtxHttp({
    socketPath,
    credential: mintEgressCredential(KEY, over.subject ?? { class: "run", runId: RUN }),
    signal: over.signal ?? new AbortController().signal,
  }).send({
    method: "GET",
    url: new URL(`https://${over.host ?? "upstream.test"}:${port}${path}`),
    headers: {},
    body: null,
    timeoutMs: 15_000,
  });
}

const refusal = async (path: string) => (await send(path)).result._unsafeUnwrapErr().message;

/** Whether `pid` runs; one that ended and waits for its parent to notice does not. */
async function runs(pid: number | undefined): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return !/^\) [ZX]/.test(stat.slice(stat.lastIndexOf(")")));
  } catch {
    return false;
  }
}

/** Whether a SIGSTOP holds `pid`. */
async function isStopped(pid: number | undefined): Promise<boolean> {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")")).startsWith(") T");
}

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

/** A proxy lock one listener holds at a time. */
function sharedLock() {
  let free = true;
  return {
    tryTake: async (): Promise<HeldProxyLock | null> => {
      if (!free) return null;
      free = false;
      return {
        held: async () => true,
        runInTx,
        release: async () => {
          free = true;
        },
      };
    },
  };
}

function listening(
  lock: ReturnType<typeof sharedLock>,
  over: Partial<EgressChildOptions> = {},
): { listener: EgressListener; started: ChildProcess[]; gone: boolean[] } {
  const started: ChildProcess[] = [];
  const gone: boolean[] = [];
  const serve = mock<ServeStore>();
  serve.listenerListening.mockResolvedValue(true);
  serve.listenerFailed.mockResolvedValue(true);
  serve.heartbeat.mockResolvedValue(true);
  const listener = runEgressListener({
    lock,
    runInTx,
    serve,
    instanceId: "me",
    egress: { failLostEgress: async () => 0 },
    takeUpCa: async () => ca,
    start: async (_ca, signal) => {
      const before = children.map(({ pid }) => pid);
      gone.push((await Promise.all(before.map(runs))).every((alive) => !alive));
      const child = await forked();
      started.push(child);
      return runOnEgressChild(child, optionsWith({ ...over, signal }));
    },
    probe: (at) => probeEgressProxy(at, 1_000),
    timing: { lockPollMs: 10, heartbeatMs: 60_000, minBackoffMs: 10, maxBackoffMs: 100 },
  });
  closers.push(() => listener.stop());
  return { listener, started, gone };
}

describe("the egress proxy's process", { timeout: 60_000 }, () => {
  it("forwards an admitted request over TLS and has its row written here", async () => {
    const completed: Array<[string, EgressCompletion]> = [];
    const begin = vi.fn<EgressAudit["begin"]>().mockResolvedValue("row-1");
    await running({
      audit: auditing({
        begin,
        complete: async (id, completion) => {
          completed.push([id, completion]);
        },
      }),
    });

    expect((await send("/there?q=1")).result._unsafeUnwrap()).toMatchObject({
      status: 200,
      body: "hello",
    });
    expect(begin).toHaveBeenCalledExactlyOnceWith({
      subject: { class: "run", runId: RUN },
      target: { method: "GET", origin: `https://upstream.test:${port}`, path: "/there" },
      requestBytes: 0,
      bindings: [],
    });
    await expect
      .poll(() => completed)
      .toEqual([["row-1", { kind: "forwarded", status: 200, responseBytes: expect.any(Number) }]]);
  });

  describe("a bound secret", () => {
    const subject = { class: "run", runId: RUN } as const;
    const path = `/there?k=${secretPlaceholder(KEY, RUN, "key")}`;
    const admit = async () =>
      ({
        kind: "admitted",
        subject,
        allow: [`upstream.test:${port}`],
        limits: "run",
        shadow: false,
        bound: [
          {
            name: "key",
            binding: {
              destination: `https://upstream.test:${port}`,
              location: "query",
              query: "k",
            },
          },
        ],
      }) as const;

    it("is sent as its value, which is asked for here", async () => {
      const begin = vi.fn<EgressAudit["begin"]>().mockResolvedValue("row-1");
      const secrets = vi
        .fn<EgressChildOptions["secrets"]>()
        .mockResolvedValue(new Map([["key", "v&1"]]));
      await running({ admit, secrets, audit: auditing({ begin }) });

      await send(path);

      expect(asked).toEqual(["/there?k=v%261"]);
      expect(secrets).toHaveBeenCalledExactlyOnceWith(subject, ["key"]);
      expect(begin).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ bindings: [{ name: "key", use: "substituted" }] }),
      );
    });

    it("refuses the request of a run that is over when its value is asked for", async () => {
      const refused = vi.fn<EgressAudit["refused"]>().mockResolvedValue();
      await running({ admit, secrets: async () => null, audit: auditing({ refused }) });

      expect(await refusal(path)).toContain("no longer in flight");
      expect(refused).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: "credential_revoked" }),
      );
      expect(asked).toEqual([]);
    });
  });

  it("holds a populate's connection to its own limits", async () => {
    await running({
      admit: async (subject) => ({
        kind: "admitted",
        subject,
        allow: [`upstream.test:${port}`],
        limits: subject.class === "populate" ? "populate" : "run",
        shadow: false,
        bound: [],
      }),
      tunnel: {
        limits: {
          ...everyLimits({ responseBytes: 10, connectionMs: 20_000 }),
          populate: { responseBytes: 100_000, connectionMs: 20_000 },
        },
        dnsTimeoutMs: 1_000,
        connectTimeoutMs: 1_000,
      },
    });

    expect((await send("/")).result.isErr()).toBe(true);
    expect(
      (await send("/", { subject: { class: "populate", runId: RUN } })).result._unsafeUnwrap(),
    ).toMatchObject({
      status: 200,
    });
  });

  it("passes on each admission as it was answered", async () => {
    const refused = vi.fn<EgressAudit["refused"]>().mockResolvedValue();
    const admit = vi
      .fn<EgressChildOptions["admit"]>()
      .mockResolvedValueOnce({ kind: "missing" })
      .mockImplementationOnce(async (subject) => ({ kind: "revoked", subject }));
    await running({ admit, audit: auditing({ refused }) });

    expect(await refusal("/")).toContain("does not know this run");
    expect(await refusal("/")).toContain("no longer in flight");
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: "credential_revoked" }),
    );
    expect(asked).toEqual([]);
  });

  it("shadows a register's request, and records its session", async () => {
    const shadowed = vi.fn<EgressAudit["shadowed"]>().mockResolvedValue();
    const subject = { class: "verify_code", registerSessionId: RUN } as const;
    await running({
      admit: async (admitted) => ({
        kind: "shadow_only",
        subject: admitted,
        allow: [`upstream.test:${port}`],
      }),
      audit: auditing({ shadowed }),
    });

    expect((await send("/", { subject })).result._unsafeUnwrap()).toMatchObject({ status: 202 });
    expect(shadowed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject }));
    expect(asked).toEqual([]);
  });

  const down = async () => {
    throw new Error("database down");
  };
  const never = () => new Promise<never>(() => {});
  it.each<[string, Partial<EgressChildOptions>]>([
    ["admission fails", { admit: down }],
    ["admission is not answered", { admit: never }],
    [
      "admission is answered with something else",
      { admit: async () => ({ kind: "yes" }) as never },
    ],
    ["the row fails", { audit: auditing({ begin: down }) }],
    ["the row is not answered", { audit: auditing({ begin: never }) }],
    ["the row is answered with something else", { audit: auditing({ begin: async () => "" }) }],
  ])("refuses a request when %s", async (_what, over) => {
    await running({ ...over, timing: { startMs: START_MS, callMs: 300, stopMs: 5_000 } });

    expect(await refusal("/")).toContain("could not check or record it");
    expect(asked).toEqual([]);
  });

  it("ends when its channel closes, and forwards nothing more", async () => {
    const { child } = await running();
    child.disconnect();
    await once(child, "exit");

    expect(await refusal("/")).toContain("not answering");
    expect(asked).toEqual([]);
  });

  it("is killed when its channel closes and it does not end", async () => {
    const { child } = await running();
    child.kill("SIGSTOP");
    child.disconnect();
    await once(child, "exit");

    expect(child.signalCode).toBe("SIGKILL");
  });

  it("ends by itself when the process that forked it is killed", async () => {
    const parent = spawn(
      process.execPath,
      ["--import", "tsx", PARENT, ENTRY, socketPath, ca.key, ca.cert],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const [line] = await once(createInterface({ input: parent.stdout }), "line");
    const pid = Number(line);
    expect(await runs(pid)).toBe(true);
    parent.kill("SIGKILL");
    await once(parent, "exit");

    try {
      await expect.poll(() => runs(pid), { timeout: 5_000 }).toBe(false);
    } finally {
      if (await runs(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("is started again by the listener after a crash, which this process survives", async () => {
    const { listener, started } = listening(sharedLock());
    await expect.poll(() => listener.state(), { timeout: START_MS }).toEqual({ kind: "listening" });
    const crashed = await send("/", { host: "crash.test" });

    expect(crashed.result._unsafeUnwrapErr().kind).toBe("network_error");
    await expect.poll(() => started.length, { timeout: START_MS }).toBe(2);
    expect(started[0]?.exitCode).not.toBe(0);
    await expect.poll(() => listener.state(), { timeout: START_MS }).toEqual({ kind: "listening" });
    expect((await send("/again")).result.isOk()).toBe(true);
  });

  it("is gone before a successor listens, killed when it does not stop", async () => {
    const lock = sharedLock();
    const over = { timing: { startMs: START_MS, callMs: 5_000, stopMs: 200 } };
    const first = listening(lock, over);
    await expect.poll(() => first.listener.state().kind, { timeout: START_MS }).toBe("listening");
    const second = listening(lock, over);
    const [old] = first.started;
    old?.kill("SIGSTOP");
    await first.listener.stop();
    await expect.poll(() => second.listener.state().kind, { timeout: START_MS }).toBe("listening");

    expect(old?.signalCode).toBe("SIGKILL");
    expect(second.gone).toEqual([true]);
  });

  it("stops when asked, once the rows of the requests it cut are complete", async () => {
    const written: unknown[] = [];
    const complete: EgressAudit["complete"] = async (...row) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      written.push(row);
    };
    const { child, proxy } = await running({ audit: auditing({ complete }) });
    void proxy.ended.then(({ kind }) => written.push(kind));
    const cut = send("/hang");
    await expect.poll(() => asked).toEqual(["/hang"]);
    await proxy.close();

    expect(written).toEqual([
      ["row", expect.objectContaining({ kind: "failed", reason: "client_aborted" })],
      "closed",
    ]);
    expect(child.exitCode).toBe(0);
    expect((await cut).result._unsafeUnwrapErr().kind).toBe("network_error");
  });

  it("completes the row begun while it stops, and sends its request nowhere", async () => {
    const begin = vi.fn<EgressAudit["begin"]>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return "late";
    });
    const complete = vi.fn<EgressAudit["complete"]>().mockResolvedValue();
    const { child, proxy } = await running({ audit: auditing({ begin, complete }) });
    const cut = send("/");
    await expect.poll(() => begin.mock.calls.length).toBe(1);
    await proxy.close();
    await cut;

    expect(complete.mock.calls).toEqual([
      ["late", { kind: "failed", reason: "client_aborted", status: null, responseBytes: 0 }],
    ]);
    expect(asked).toEqual([]);
    expect(child.exitCode).toBe(0);
  });

  it("refuses a request without asking once too many calls are open", async () => {
    const stuck = Promise.withResolvers<void>();
    const admit = vi.fn<EgressChildOptions["admit"]>(async () => {
      await stuck.promise;
      return { kind: "missing" };
    });
    const { child } = await running({ admit, calls: new EgressCalls(2) });
    const asks = vi.fn();
    child.on("message", asks);
    const waiting = [send("/"), send("/")];
    await expect.poll(() => admit.mock.calls.length).toBe(2);

    expect(await refusal("/")).toContain("could not check or record it");
    expect(asks).toHaveBeenCalledTimes(2);
    stuck.resolve();
    await Promise.all(waiting);
    expect(await refusal("/")).not.toContain("could not check or record it");
    expect(asks).toHaveBeenCalledTimes(3);
  });

  it("cuts a run's request in flight when the run ends", async () => {
    const complete = vi.fn<EgressAudit["complete"]>().mockResolvedValue();
    await running({ audit: auditing({ complete }) });
    const ended = new AbortController();
    const cut = send("/hang", { signal: ended.signal });
    await expect.poll(() => asked).toEqual(["/hang"]);
    ended.abort();
    await cut;

    await expect.poll(() => upstreamSockets.size, { timeout: 2_000 }).toBe(0);
    await expect
      .poll(() => complete.mock.calls)
      .toEqual([["row", expect.objectContaining({ reason: "client_aborted" })]]);
  });

  it("goes on serving after a malformed message to it", async () => {
    const failed = captureLogLines("error");
    const { child } = await running();
    child.send({ type: "answer", id: "planted" });

    expect((await send("/")).result.isOk()).toBe(true);
    expect(failed().map(({ msg }) => msg)).toEqual(["skills egress proxy got a malformed message"]);
  });

  it("does not start when it cannot be forked", async () => {
    const node = process.execPath;
    process.execPath = join(dir, "absent");
    try {
      await expect(forkEgressChild(entry, socketPath)).rejects.toThrow("ENOENT");
    } finally {
      process.execPath = node;
    }
  });

  it("leaves a signal to its process group to the process that forked it", async () => {
    const { child } = await running();
    child.kill("SIGINT");
    child.kill("SIGTERM");

    expect((await send("/")).result.isOk()).toBe(true);
    expect(child.exitCode).toBeNull();
  });

  it("is gone when it did not start: in time, before it was given up on, or at all", async () => {
    const late = await forked();
    late.kill("SIGSTOP");
    const timing = { startMs: 200, callMs: 1, stopMs: 1 };
    await expect(runOnEgressChild(late, optionsWith({ timing }))).rejects.toThrow("timed out");
    expect(late.signalCode).toBe("SIGKILL");

    const unwanted = await forked();
    const stopping = new AbortController();
    const start = runOnEgressChild(unwanted, optionsWith({ signal: stopping.signal }));
    stopping.abort();
    await expect(start).rejects.toThrow("aborted");
    expect(unwanted.signalCode).toBe("SIGKILL");

    await rm(join(dir, "upstream.pem"));
    const errors = captureLogLines("error");
    const broken = await forked();
    await expect(runOnEgressChild(broken, optionsWith({}))).rejects.toThrow("did not start");
    expect(broken.exitCode).toBe(1);
    expect(errors()).toContainEqual(
      expect.objectContaining({ msg: "skills egress proxy ended before it listened", code: 1 }),
    );
  });

  it("has no secret, setting or preload of this process's in its environment and arguments", async () => {
    vi.stubEnv("COGMO_MASTER_KEY", "planted-master-key");
    vi.stubEnv("NODE_OPTIONS", "--no-deprecation");
    const { child } = await running();
    vi.unstubAllEnvs();
    const [environ, cmdline] = await Promise.all(
      ["environ", "cmdline"].map(async (file) =>
        (await readFile(`/proc/${child.pid}/${file}`, "utf8")).split("\0").filter(Boolean),
      ),
    );

    expect(environ?.map((entry) => entry.split("=")[0]).sort()).toEqual([
      "LOG_LEVEL",
      "NODE_CHANNEL_FD",
      "NODE_CHANNEL_SERIALIZATION_MODE",
      "NODE_ENV",
    ]);
    expect(cmdline).toEqual([
      process.execPath,
      "--permission",
      `--allow-fs-read=${entry}`,
      `--allow-fs-read=${dir}`,
      `--allow-fs-write=${dir}`,
      "--allow-net",
      "--disallow-code-generation-from-strings",
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=DEP0169",
      entry,
    ]);
  });

  it("logs what it printed as a count, and its crash without the error's text", async () => {
    const warned = captureLogLines("warn");
    const failed = captureLogLines("error");
    const { child, proxy } = await running();
    await send("/", { host: "print.test" });
    await send("/", { host: "crash.test" });
    await once(child, "close");

    expect(await proxy.ended).toEqual({ kind: "exited", code: 1, signal: null });
    expect(failed()).toMatchObject([
      {
        msg: "skills egress proxy crashed",
        err: {
          name: "TypeError",
          frames: [expect.stringContaining("egress-child.cjs")],
        },
      },
    ]);
    expect(warned()).toMatchObject([
      { msg: "skills egress proxy printed text, which is withheld", bytes: expect.any(Number) },
    ]);
    expect(JSON.stringify([warned(), failed()])).not.toContain("planted");
  });
});

describe("a process that does not behave", { timeout: 60_000 }, () => {
  /** Runs `script` in the proxy's place, once it has been sent its start. */
  async function misbehaving(script: string, over: Partial<EgressChildOptions> = {}) {
    const file = join(dir, "misbehaving.cjs");
    await writeFile(
      file,
      `const call = (id) => process.send({ type: "call", id, call: { method: "admit", subject: { class: "run", runId: "${RUN}" } } });
       process.once("message", () => { process.send({ type: "listening" }); ${script} });`,
    );
    const child = fork(file, [], { execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(child);
    const sent = vi.spyOn(child, "send");
    return { child, sent, proxy: await runOnEgressChild(child, optionsWith(over)) };
  }

  it("has a bounded number of calls answered, those of the process before it included", async () => {
    const stuck = Promise.withResolvers<void>();
    const admit = vi.fn<EgressChildOptions["admit"]>(async () => {
      await stuck.promise;
      return { kind: "missing" };
    });
    const failed = captureLogLines("error");
    const calls = new EgressCalls(80);
    // Exits once as many calls failed as it is told to expect.
    const flood = (failures: number) => `
      let failed = 0;
      process.on("message", ({ type }) => {
        if (type === "failed" && ++failed === ${failures}) process.exit(0);
      });
      for (let id = 1; id <= 500; id++) call(id);`;
    try {
      const first = await misbehaving(flood(420), { admit, calls });
      await first.proxy.ended;
      const second = await misbehaving(flood(500), { admit, calls });
      await second.proxy.ended;

      expect(admit).toHaveBeenCalledTimes(80);
      expect(failed().map(({ msg, max }) => ({ msg, max }))).toEqual(
        // Once for each process.
        Array(2).fill({ msg: "skills egress proxy's calls pile up; failing more", max: 80 }),
      );
    } finally {
      stuck.resolve();
    }
  });

  it("is still asked to stop while it does not read", async () => {
    const allow = Array.from({ length: 5_000 }, (_, i) => `host-${i}.example.test`);
    const admit = vi.fn<EgressChildOptions["admit"]>(async (subject) => ({
      kind: "admitted",
      subject,
      allow,
      limits: "run",
      shadow: false,
      bound: [],
    }));
    const { child, proxy } = await misbehaving(
      `process.on("message", ({ type }) => { if (type === "stop") process.exit(0); });
       for (let id = 1; id <= 50; id++) call(id);
       setTimeout(() => process.kill(process.pid, "SIGSTOP"), 0);`,
      { admit },
    );
    await expect.poll(() => admit.mock.calls.length).toBe(50);
    // Its calls can all be here before it stops, and a SIGCONT sent by then is lost.
    await expect.poll(() => isStopped(child.pid), { timeout: 5_000 }).toBe(true);
    const closed = proxy.close();
    child.kill("SIGCONT");
    await closed;

    expect(child.exitCode).toBe(0);
  });

  it("is sent no more while it does not read", async () => {
    const allow = Array.from({ length: 5_000 }, (_, i) => `host-${i}.example.test`);
    const admit = vi.fn<EgressChildOptions["admit"]>(async (subject) => ({
      kind: "admitted",
      subject,
      allow,
      limits: "run",
      shadow: false,
      bound: [],
    }));
    const { sent } = await misbehaving(
      `for (let id = 1; id <= 50; id++) call(id);
       setTimeout(() => process.kill(process.pid, "SIGSTOP"), 0);`,
      { admit },
    );
    await expect.poll(() => admit.mock.calls.length).toBe(50);

    expect(sent.mock.calls.length).toBeLessThan(25);
  });

  it("has only the proxy's own log lines logged, and one line for all its malformed messages", async () => {
    const failed = captureLogLines("error");
    const warned = captureLogLines("warn");
    const line = { level: 50, component: "skills.egress", msg: "skills egress proxy crashed" };
    const lines = [
      { ...line, pad: "planted".repeat(10_000) },
      { ...line, msg: "planted" },
      { ...line, err: { name: "planted text" } },
      { ...line, err: { name: "Error", code: "PLANTED" } },
      { ...line, err: { name: "Error", frames: ["planted"] } },
      { ...line, err: { name: "RangeError" } },
    ].map((entry) => `${JSON.stringify(entry)}\n`);
    const { child } = await misbehaving(
      `process.send("planted"); process.send("planted");
       process.stdout.write(${JSON.stringify(lines.join(""))}, () => process.disconnect());`,
    );
    await once(child, "close");

    expect(failed().map(({ msg, err }) => ({ msg, err }))).toEqual(
      expect.arrayContaining([
        { msg: "skills egress proxy's process sent a malformed message", err: undefined },
        { msg: line.msg, err: { name: "RangeError" } },
      ]),
    );
    expect(failed()).toHaveLength(2);
    expect(warned()).toMatchObject([
      { bytes: lines.slice(0, -1).reduce((total, text) => total + text.length - 1, 0) },
    ]);
    expect(JSON.stringify([warned(), failed()])).not.toContain("lanted");
  });
});
