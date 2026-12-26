import { ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { mockFilesService, mockMcpStore } from "../../test/factories.js";
import type { CtxHttp } from "../ctx-http.js";
import { frontmatterSchemas } from "../deploy/schemas.js";
import { hashLockfileContents } from "../deps.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import { egressMask, mintEgressCredential } from "../egress/credential.js";
import type { RunEgress } from "../egress/run-egress.js";
import { parseManifest } from "../manifest.js";
import { type TaskOutcome, withheldOutcome } from "../protocol.js";
import type { SkillRunServices } from "../run-as.js";
import { SkillSourceCache, type SkillSourceCacheEntry } from "../source-cache.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { SkillRow, SkillRunRow, SkillStore } from "../store/index.js";
import type { SkillManifest } from "../types.js";
import { executeRun } from "./execute-run.js";
import { dispatchToRuntime, type RuntimeConfig, type RuntimeTask } from "./runtime.js";

vi.mock("./runtime.js", () => ({ dispatchToRuntime: vi.fn() }));

const MANIFEST = `---
name: echo
description: echoes its input back
tier: wasm
inputs:
  type: object
  properties: {}
dependencies:
  - idna==3.10
---
`;
const LOCKFILE = `idna==3.10 --hash=sha256:${"0".repeat(64)}\n`;

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

function cachedEntry() {
  const { manifest } = expectOk(parseManifest(MANIFEST));
  return new SkillSourceCache(undefined).put(
    "sha-1",
    { manifest, body: "" },
    expectDefined(frontmatterSchemas(manifest), "the manifest's schemas"),
    { hash: hashLockfileContents(LOCKFILE), contents: LOCKFILE },
  );
}

function runtimeConfig(resolve: RuntimeConfig["resolveWasmPackages"]): RuntimeConfig {
  return {
    pyodidePackageCacheDir: "/cache",
    pyodideDistDir: "/dist",
    wasmChildrenDir: "/children",
    resolveWasmPackages: resolve,
    containerImage: "image",
    depsCacheVolumeName: undefined,
    containerEgress: undefined,
  };
}

/** A runtime that asks the gate, then reports `outcome` when it may send; withheld otherwise. */
function sendingRuntime(outcome: TaskOutcome) {
  return async (_c: RuntimeConfig, _r: unknown, task: RuntimeTask): Promise<TaskOutcome> => {
    const decision = await task.dispatch();
    return decision.kind === "send" ? outcome : withheldOutcome();
  };
}

/** A runtime that fails before its gate, as a pool, worker or populate failure does. */
function failingRuntime(outcome: TaskOutcome) {
  return async (): Promise<TaskOutcome> => outcome;
}

const SWEPT_ROW = mock<SkillRunRow>({ id: "run-1", errorKind: "host_lost" });

/** `entry` with `manifest`'s fields over its own. */
function networked(
  entry: SkillSourceCacheEntry,
  manifest: Partial<SkillManifest>,
): SkillSourceCacheEntry {
  return { ...entry, manifest: { ...entry.manifest, ...manifest } };
}

const CREDENTIAL = mintEgressCredential(new Uint8Array(32).fill(1), {
  class: "run",
  runId: "0190a5f0-0000-7000-8000-000000000001",
});

function egressStub(healthy: boolean) {
  const session = {
    http: { send: vi.fn<CtxHttp["send"]>() },
    mask: egressMask(CREDENTIAL),
    placeholder: (name: string) => `placeholder-${name}`,
    secretIssued: vi.fn(),
    close: vi.fn(),
  };
  return {
    session,
    open: vi.fn<RunEgress["open"]>(() => session),
    healthy: vi.fn(async () => healthy),
    unavailableSecrets: vi.fn<RunEgress["unavailableSecrets"]>(async () => []),
    containers: mock<ContainerEgress>(),
    registerSessions: mock<SkillEgressStore>(),
    listenerId: async () => null,
  };
}

describe("executeRun", () => {
  const store = mock<SkillStore>();
  const secretsStore = mock<SecretsStore>();
  const resolve = vi.fn<RuntimeConfig["resolveWasmPackages"]>();
  const packages = { builtins: ["pydantic"], wheelDir: "/wheels/abc" };

  beforeEach(() => {
    store.transitionToDispatched.mockReset();
    store.transitionToExecuted.mockReset();
    store.failBeforeDispatch.mockReset();
    store.transitionToDispatched.mockResolvedValue({ kind: "dispatched" });
    store.transitionToExecuted.mockResolvedValue({ kind: "transitioned" });
    store.failBeforeDispatch.mockResolvedValue({ kind: "transitioned" });
  });

  async function execute(egress?: RunEgress, manifest: Partial<SkillManifest> = {}) {
    return executeRun(
      {
        store,
        runInTx: fakeRunInTx,
        secretsStore,
        mcpStore: mockMcpStore(),
        userTimezone: "UTC",
        runtime: runtimeConfig(resolve),
        ctxHttp: undefined,
        egress,
      },
      {
        run: { id: "run-1", key: "skill-tool:call-1", createdAt: new Date() },
        skill: mock<SkillRow>({ name: "echo", tier: "wasm" }),
        cached: networked(cachedEntry(), manifest),
        inputs: {},
        runAs: {
          userId: "user-1",
          profileId: "profile-1",
          service: { memory: mock<SkillRunServices["memory"]>(), files: mockFilesService() },
        },
        runtime: { kind: "wasm", packages },
      },
    );
  }

  it("dispatches with the wall clock's deadline, then records the output from dispatched", async () => {
    vi.mocked(dispatchToRuntime).mockImplementation(
      sendingRuntime({ ok: true, output: { echo: 1 } }),
    );
    const before = Date.now();

    const executed = await execute();

    expect(executed).toEqual({
      kind: "executed",
      outcome: { kind: "output", output: { echo: 1 } },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchToRuntime).mock.calls[0]?.[1]).toEqual({ kind: "wasm", packages });
    // The runtime enforces the wall clock the deadline counts from.
    expect(vi.mocked(dispatchToRuntime).mock.calls[0]?.[2].wallClockS).toBe(30);
    // The task carries the run and the invocation's key, which `ctx.run()` returns.
    expect(vi.mocked(dispatchToRuntime).mock.calls[0]?.[2].run).toEqual({
      id: "run-1",
      key: "skill-tool:call-1",
    });
    const dispatched = store.transitionToDispatched.mock.calls[0]?.[1];
    // The wasm tier's 30 s wall clock plus the 60 s grace.
    expect(dispatched?.deadlineAt.getTime()).toBeGreaterThanOrEqual(before + 90_000);
    expect(dispatched?.deadlineAt.getTime()).toBeLessThanOrEqual(Date.now() + 90_000);
    expect(store.transitionToExecuted).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "run-1", outcome: { kind: "output", output: { echo: 1 } } }),
    );
    expect(store.failBeforeDispatch).not.toHaveBeenCalled();
  });

  it("records a dispatched task's error with its kind; a worker's output_invalid keeps no output", async () => {
    vi.mocked(dispatchToRuntime).mockImplementation(
      sendingRuntime({ ok: false, errorKind: "output_invalid", error: "output is not JSON" }),
    );

    const executed = await execute();

    const outcome = {
      kind: "error",
      error: { kind: "output_invalid", message: "output is not JSON", output: null },
    };
    expect(executed).toEqual({ kind: "executed", outcome });
    expect(store.transitionToExecuted).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "run-1", outcome }),
    );
  });

  it("records the output a worker's output_invalid kept", async () => {
    vi.mocked(dispatchToRuntime).mockImplementation(
      sendingRuntime({
        ok: false,
        errorKind: "output_invalid",
        error: "doubled: Field required",
        output: { receipt: "r-1" },
      }),
    );

    expect(await execute()).toEqual({
      kind: "executed",
      outcome: {
        kind: "error",
        error: {
          kind: "output_invalid",
          message: "doubled: Field required",
          output: { receipt: "r-1" },
        },
      },
    });
  });

  it("records a task that failed before its gate from started, saying no skill code ran", async () => {
    vi.mocked(dispatchToRuntime).mockImplementation(
      failingRuntime({
        ok: false,
        errorKind: "dependency_unavailable",
        error: "skill_venv_failed",
      }),
    );

    const executed = await execute();

    const error = {
      kind: "dependency_unavailable",
      message: "skill_venv_failed (no skill code ran)",
    };
    expect(executed).toEqual({ kind: "executed", outcome: { kind: "error", error } });
    expect(store.transitionToDispatched).not.toHaveBeenCalled();
    expect(store.transitionToExecuted).not.toHaveBeenCalled();
    expect(store.failBeforeDispatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "run-1", error }),
    );
  });

  it("returns the swept row when the sweeper finished the run before the gate", async () => {
    store.transitionToDispatched.mockResolvedValue({ kind: "swept", row: SWEPT_ROW });
    store.failBeforeDispatch.mockResolvedValue({ kind: "swept", row: SWEPT_ROW });
    vi.mocked(dispatchToRuntime).mockImplementation(sendingRuntime({ ok: true, output: 1 }));

    const executed = await execute();

    assertKind(executed, "swept");
    expect(executed.row).toBe(SWEPT_ROW);
    expect(store.transitionToExecuted).not.toHaveBeenCalled();
  });

  it("returns the swept row when the sweeper finished the run before the outcome landed", async () => {
    store.transitionToExecuted.mockResolvedValue({ kind: "swept", row: SWEPT_ROW });
    vi.mocked(dispatchToRuntime).mockImplementation(sendingRuntime({ ok: true, output: 1 }));

    const executed = await execute();

    assertKind(executed, "swept");
    expect(executed.row).toBe(SWEPT_ROW);
  });

  it("throws on an output, or a kind no runtime reports unsent, from a task never dispatched", async () => {
    vi.mocked(dispatchToRuntime).mockImplementation(failingRuntime({ ok: true, output: 1 }));
    await expect(execute()).rejects.toThrow(/returned an output for a task it never sent/);

    vi.mocked(dispatchToRuntime).mockImplementation(
      failingRuntime({ ok: false, errorKind: "skill_raised", error: "boom" }),
    );
    await expect(execute()).rejects.toThrow(/reported skill_raised for a task it never sent/);
    expect(store.failBeforeDispatch).not.toHaveBeenCalled();
  });

  describe("with the egress proxy on", () => {
    const NETWORK = { network: { allow: ["api.test"] } };
    const RAISED: TaskOutcome = { ok: false, errorKind: "skill_raised", error: "boom" };

    it("sends the run's requests through it, and closes them when the task ends", async () => {
      const egress = egressStub(true);
      egress.session.http.send.mockResolvedValue({
        result: ok({ status: 200, headers: {}, body: "" }),
        target: "https://api.test/",
        recorded: true,
      });
      vi.mocked(dispatchToRuntime).mockImplementation(async (config, runtime, task) => {
        await task.ctxHandler.handle({
          method: "http.request",
          args: { method: "GET", url: "https://api.test/" },
        });
        expect(egress.session.close).not.toHaveBeenCalled();
        return sendingRuntime({ ok: true, output: 1 })(config, runtime, task);
      });

      await execute(egress, NETWORK);

      expect(egress.open).toHaveBeenCalledExactlyOnceWith("run-1");
      expect(egress.session.http.send).toHaveBeenCalledTimes(1);
      expect(egress.session.close).toHaveBeenCalledTimes(1);
      expect(egress.healthy).not.toHaveBeenCalled();
    });

    it("gives a bound secret as the run's placeholder for it", async () => {
      const egress = egressStub(true);
      secretsStore.getSecret.mockResolvedValue("raw-value");
      const given = vi.fn();
      vi.mocked(dispatchToRuntime).mockImplementation(async (config, runtime, task) => {
        given(await task.ctxHandler.handle({ method: "secrets.get", args: { name: "api_key" } }));
        return sendingRuntime({ ok: true, output: 1 })(config, runtime, task);
      });
      const binding = {
        destination: "https://api.example.com/*",
        location: "query",
        query: "key",
      } as const;

      await execute(egress, { ...NETWORK, secrets: [{ name: "api_key", binding }] });

      const answer = JSON.stringify(given.mock.calls);
      expect(answer).toContain("placeholder-api_key");
      expect(answer).not.toContain("raw-value");
    });

    it("tells it which raw secrets the run was given", async () => {
      const egress = egressStub(true);
      secretsStore.getSecret.mockResolvedValue("raw-value");
      vi.mocked(dispatchToRuntime).mockImplementation(async (config, runtime, task) => {
        await task.ctxHandler.handle({ method: "secrets.get", args: { name: "api_key" } });
        return sendingRuntime({ ok: true, output: 1 })(config, runtime, task);
      });

      await execute(egress, { ...NETWORK, secrets: [{ name: "api_key" }] });

      expect(egress.session.secretIssued).toHaveBeenCalledExactlyOnceWith("raw-value");
    });

    it.each([
      ["masks the egress credential in the audit of the run's calls", true, "[egress credential]"],
      ["audits the run's calls as they are with the proxy off", false, CREDENTIAL],
    ])("%s", async (_name, on, target) => {
      vi.mocked(dispatchToRuntime).mockImplementation(async (config, runtime, task) => {
        await task.ctxHandler.handle({ method: "files.read", args: { path: CREDENTIAL } });
        return sendingRuntime({ ok: true, output: 1 })(config, runtime, task);
      });

      await execute(on ? egressStub(true) : undefined, {});

      expect(store.recordContextCall).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ method: "files.read", target }),
      );
    });

    it("closes them when the runtime throws", async () => {
      const egress = egressStub(true);
      vi.mocked(dispatchToRuntime).mockRejectedValue(new Error("bug"));

      await expect(execute(egress, NETWORK)).rejects.toThrow("bug");
      expect(egress.session.close).toHaveBeenCalledTimes(1);
    });

    it.each(["skill_raised", "skill_failed", "skill_retryable", "wall_clock_exceeded"] as const)(
      "records egress_unavailable for a run that ended %s with the proxy down",
      async (errorKind) => {
        vi.mocked(dispatchToRuntime).mockImplementation(
          sendingRuntime({ ok: false, errorKind, error: "boom" }),
        );

        const error = {
          kind: "egress_unavailable",
          message: "the egress proxy is not answering; the skill ended with: boom",
        };
        expect(await execute(egressStub(false), NETWORK)).toEqual({
          kind: "executed",
          outcome: { kind: "error", error },
        });
        expect(store.transitionToExecuted).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ outcome: { kind: "error", error } }),
        );
      },
    );

    it("keeps the skill's own error when the refused secrets cannot be read", async () => {
      const egress = egressStub(true);
      egress.unavailableSecrets.mockRejectedValue(new Error("database down"));
      vi.mocked(dispatchToRuntime).mockImplementation(sendingRuntime(RAISED));

      const executed = await execute(egress, NETWORK);

      assertKind(executed, "executed");
      expect(executed.outcome).toMatchObject({ kind: "error", error: { kind: "skill_raised" } });
    });

    it("records credential_unavailable, naming the secrets, whether or not the proxy is up", async () => {
      vi.mocked(dispatchToRuntime).mockImplementation(sendingRuntime(RAISED));
      for (const healthy of [true, false]) {
        const egress = egressStub(healthy);
        egress.unavailableSecrets.mockResolvedValue(["api_key", "token"]);

        const executed = await execute(egress, NETWORK);

        assertKind(executed, "executed");
        expect(executed.outcome).toEqual({
          kind: "error",
          error: {
            kind: "credential_unavailable",
            message:
              "the egress proxy had no usable value for api_key, token; the skill ended with: boom",
          },
        });
      }
    });

    it.each([
      ["the proxy is up", true, NETWORK, RAISED],
      ["the skill has no network", false, {}, RAISED],
      [
        "the error is not the skill's",
        false,
        NETWORK,
        { ok: false, errorKind: "memory_exceeded", error: "boom" } as const,
      ],
    ])("keeps the error when %s", async (_name, healthy, manifest, outcome) => {
      vi.mocked(dispatchToRuntime).mockImplementation(sendingRuntime(outcome));

      const executed = await execute(egressStub(healthy), manifest);

      assertKind(executed, "executed");
      assertKind(executed.outcome, "error");
      expect(executed.outcome.error).toMatchObject({
        kind: outcome.ok ? "" : outcome.errorKind,
        message: "boom",
      });
    });
  });
});
