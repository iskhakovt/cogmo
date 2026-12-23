import { PassThrough } from "node:stream";
import { ok } from "neverthrow";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { ExecStreamingHandle, SandboxClient, SandboxSession } from "../../sandbox/index.js";
import { expectDefined } from "../../test/assertions.js";
import { failedStatement } from "../../test/database-error.js";
import { sendingGate } from "../../test/factories.js";
import { captureLogLines } from "../../test/log-lines.js";
import { type ExecScript, fakeExec } from "../../test/session-harness.js";
import type { CtxHandler } from "../dispatcher.js";
import {
  type DispatchGate,
  type TaskInvoke,
  TaskInvokeSchema,
  withheldOutcome,
} from "../protocol.js";
import { ContainerSkillWorker, type InvokeParams } from "./worker.js";

const SUPERVISOR_READY = JSON.stringify({ type: "supervisor_ready", protocolVersion: 10 });

/** sha256-shaped, as `task_invoke.lockfileHash` requires. */
const LOCKFILE_HASH = "ab".repeat(32);

interface FakeSandboxBundle {
  sandbox: SandboxClient;
  session: SandboxSession;
  /** stdin we hand to the worker; the test pushes mock task_result lines into stdout. */
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  /** exec.dispose call count — the worker calls dispose during teardown. */
  execDisposeCalls: { count: number };
  /** Calls captured for assertion. */
  calls: string[];
}

function buildFakeSandbox(): FakeSandboxBundle {
  const calls: string[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const execDisposeCalls = { count: 0 };

  const exec: ExecStreamingHandle = {
    stdin: stdin,
    stdout: stdout,
    stderr: stderr,
    exited: Promise.resolve(ok({ exitCode: 0 })),
    wait: async () => ({ exitCode: 0 }),
    dispose: async () => {
      execDisposeCalls.count += 1;
    },
  };

  const session: SandboxSession = {
    state: {
      taskId: "worker-fake",
      containerRowId: "row-1",
      dockerId: "docker-fake",
    },
    exec: vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      wallTimeSeconds: 0,
      truncated: false,
    })),
    execStreaming: vi.fn(async (cmd) => {
      calls.push(`exec:${cmd[0]}`);
      stdout.write(`${SUPERVISOR_READY}\n`);
      return exec;
    }),
  };

  const sandbox: SandboxClient = {
    healthCheck: vi.fn(),
    reconcileCrashedInstances: vi.fn(),
    ensureImagePresent: vi.fn(async (image: string) => {
      calls.push(`ensureImage:${image}`);
    }),
    create: vi.fn(async (spec) => {
      calls.push(`create:${spec.taskId}:${spec.image}`);
      return session;
    }),
    resume: vi.fn(async () => session),
    tryResumeByTaskId: vi.fn(async () => null),
    delete: vi.fn(async (s) => {
      calls.push(`delete:${s.state.taskId}`);
    }),
    deleteByTaskId: vi.fn(async () => {}),
    shutdown: vi.fn(),
  };

  return { sandbox, session, stdin, stdout, stderr, execDisposeCalls, calls };
}

const noopCtx: CtxHandler = { handle: async () => ok(null) };

function invokeParams(taskId: string): InvokeParams {
  return {
    taskId,
    run: { id: taskId, key: `key-${taskId}` },
    skillName: "test",
    body: 'async def run(inputs, ctx):\n    return {"ok": 1}\n',
    inputs: {},
    networked: false,
    ctxHandler: noopCtx,
    dispatch: sendingGate(),
    wallClockS: 60,
  };
}

/** What the supervisor sends once a task's processes are all gone. */
function taskExited(id: string): string {
  return `${JSON.stringify({ type: "task_exited", id })}\n`;
}

function taskResultLine(id: string, output: unknown): string {
  return `${JSON.stringify({ type: "task_result", id, ok: true, output })}\n`;
}

/** The `task_invoke` frames in a chunk the worker wrote to the supervisor's stdin. */
function taskInvokesIn(chunk: Buffer): TaskInvoke[] {
  return chunk
    .toString("utf-8")
    .split("\n")
    .filter((l) => l.length > 0)
    .flatMap((line) => {
      const parsed = TaskInvokeSchema.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data] : [];
    });
}

/**
 * Auto-respond to any `task_invoke` line with a matching `task_result` and
 * `task_exited` on stdout. Used by happy-path tests that don't care about
 * ctx bridging. Optionally pre-set the result shape.
 */
function autoRespond(
  bundle: FakeSandboxBundle,
  result: { ok: boolean; output?: unknown; errorKind?: string; error?: string },
): void {
  bundle.stdin.on("data", (chunk: Buffer) => {
    for (const invoke of taskInvokesIn(chunk)) {
      bundle.stdout.write(`${JSON.stringify({ type: "task_result", id: invoke.id, ...result })}\n`);
      bundle.stdout.write(taskExited(invoke.id));
    }
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ContainerSkillWorker", () => {
  it("ensures image, creates session, spawns supervisor exec at construction", async () => {
    const { sandbox, calls } = buildFakeSandbox();
    const worker = await ContainerSkillWorker.create({
      workerId: "w-1",
      sandbox,
      image: "python:3.14-slim",
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect(calls).toContain("ensureImage:python:3.14-slim");
    expect(calls).toContain("create:w-1:python:3.14-slim");
    expect(calls).toContain("exec:python3");
    expect(worker.workerId).toBe("w-1");
    expect(worker.state).toBe("idle");
    expect(worker.taskCount).toBe(0);
  });

  it("starts the supervisor isolated, so modules in its task-writable cwd never load", async () => {
    // Why `-I`: see `SUPERVISOR_CMD`. The container suite plants a module and
    // runs a task that imports it (`runner.container.integration.test.ts`).
    const { sandbox, session } = buildFakeSandbox();
    await ContainerSkillWorker.create({
      workerId: "w-isolated",
      sandbox,
      image: "cogmo-skills:test",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(session.execStreaming).toHaveBeenCalledWith(
      ["python3", "-I", "-u", "-m", "cogmo_skills_runtime"],
      expect.objectContaining({ attachStdin: true }),
    );
  });

  it("merges per-skill resource overrides on top of defaults", async () => {
    const { sandbox } = buildFakeSandbox();
    await ContainerSkillWorker.create({
      workerId: "w-2",
      sandbox,
      image: "python:3.14-slim",
      expiresAt: new Date(Date.now() + 60_000),
      resourceLimits: { memory_bytes: 256 * 1024 * 1024 },
    });
    expect(sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceLimits: expect.objectContaining({
          memory_bytes: 256 * 1024 * 1024,
          cpus: 1,
          pids: 1024,
        }),
      }),
    );
  });

  it("creates the worker's session without a Docker socket", async () => {
    const { sandbox } = buildFakeSandbox();
    await ContainerSkillWorker.create({
      workerId: "w-socket",
      sandbox,
      image: "python:3.14-slim",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(sandbox.create).toHaveBeenCalledWith(expect.objectContaining({ dockerSocket: false }));
  });

  it("creates the worker as container root on a read-only root, whose writable mounts leave memory over", async () => {
    const { sandbox } = buildFakeSandbox();
    const memory = 256 * 1024 * 1024;
    await ContainerSkillWorker.create({
      workerId: "w-isolated",
      sandbox,
      image: "cogmo-skills:test",
      resourceLimits: { memory_bytes: memory },
      expiresAt: new Date(Date.now() + 60_000),
    });

    const { user, readOnlyRoot } = expectDefined(
      vi.mocked(sandbox.create).mock.calls[0],
      "create",
    )[0];
    expect(user).toEqual({ uid: 0, gid: 0, capabilities: ["SETUID", "SETGID", "KILL"] });
    const { tmpfs, execGroups, shmSizeBytes } = expectDefined(readOnlyRoot, "readOnlyRoot");
    // The supervisor's `WIPED_DIRS`, the two the daemon mounts aside.
    expect(tmpfs.map(({ path }) => path)).toEqual(["/tmp", "/home/cogmo", "/var/tmp"]);
    // A task that owned one could leave a mode or a timestamp on it.
    for (const mount of tmpfs) expect(mount).toMatchObject({ uid: 0, mode: 0o1777 });
    expect(execGroups).toMatchObject({ path: "/run/cogmo-exec", uid: 0, mode: 0o700 });
    const mounted = tmpfs.reduce((sum, { sizeBytes }) => sum + sizeBytes, shmSizeBytes);
    expect(mounted).toBeLessThanOrEqual((memory * 5) / 8);
  });

  it("mounts the venv volume read-only", async () => {
    const { sandbox } = buildFakeSandbox();
    await ContainerSkillWorker.create({
      workerId: "w-vol",
      sandbox,
      image: "cogmo-skills:test",
      expiresAt: new Date(Date.now() + 60_000),
      depsCacheVolumeName: "cogmo-skills-venvs",
    });
    expect(sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        dependencyCache: { volume: "cogmo-skills-venvs", readOnly: true },
      }),
    );
  });

  it("mounts no venv volume when given none", async () => {
    const { sandbox } = buildFakeSandbox();
    await ContainerSkillWorker.create({
      workerId: "w-novol",
      sandbox,
      image: "cogmo-skills:test",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const spec = vi.mocked(sandbox.create).mock.calls[0]?.[0];
    expect(spec).toBeDefined();
    if (!spec) return;
    expect("dependencyCache" in spec).toBe(false);
  });

  it("disposes session if execStreaming throws after create", async () => {
    const bundle = buildFakeSandbox();
    vi.mocked(bundle.session.execStreaming).mockRejectedValueOnce(new Error("exec failed"));
    await expect(
      ContainerSkillWorker.create({
        workerId: "w-fail",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toThrow(/exec failed/);
    // Session must be cleaned up so the container doesn't leak when the
    // supervisor process couldn't even start.
    expect(bundle.sandbox.delete).toHaveBeenCalled();
  });

  describe("a session delete that failed in the database", () => {
    const failed = failedStatement(["PLANTED-PARAM"], "57014");

    async function expectLogged(msg: string, run: (b: FakeSandboxBundle) => Promise<unknown>) {
      const warnings = captureLogLines("warn");
      const bundle = buildFakeSandbox();
      vi.mocked(bundle.sandbox.delete).mockRejectedValue(failed);

      await run(bundle);

      expect(warnings()).toContainEqual(
        expect.objectContaining({
          msg,
          err: expect.objectContaining({ name: "DrizzleQueryError", code: "57014" }),
        }),
      );
      expect(JSON.stringify(warnings())).not.toContain("PLANTED");
    }

    const create = (bundle: FakeSandboxBundle) =>
      ContainerSkillWorker.create({
        workerId: "w-delete",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });

    it("is logged without the statement's text after an exec that failed", async () => {
      await expectLogged("session.delete failed while cleaning up after failed exec", (bundle) => {
        vi.mocked(bundle.session.execStreaming).mockRejectedValueOnce(new Error("exec failed"));
        return expect(create(bundle)).rejects.toThrow("exec failed");
      });
    });

    it("is logged without the statement's text after a refused supervisor", async () => {
      await expectLogged(
        "session.delete failed while cleaning up after a refused supervisor",
        (bundle) => {
          bundle.stdout.write(taskResultLine("t-early", null));
          return expect(create(bundle)).rejects.toThrow();
        },
      );
    });

    it("is logged without the statement's text on dispose", async () => {
      await expectLogged("worker dispose: sandbox.delete failed", async (bundle) =>
        (await create(bundle)).dispose(),
      );
    });
  });

  describe("supervisor handshake", () => {
    /** A supervisor exec whose stdout the test drives, announcing nothing by itself. */
    function silentSupervisor(bundle: FakeSandboxBundle): void {
      vi.mocked(bundle.session.execStreaming).mockImplementation(async () => ({
        stdin: bundle.stdin,
        stdout: bundle.stdout,
        stderr: new PassThrough(),
        exited: Promise.resolve(ok({ exitCode: 0 })),
        wait: async () => ({ exitCode: 0 }),
        dispose: async () => {
          bundle.execDisposeCalls.count += 1;
        },
      }));
    }

    function create(bundle: FakeSandboxBundle): Promise<ContainerSkillWorker> {
      return ContainerSkillWorker.create({
        workerId: "w-hs",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:old",
        expiresAt: new Date(Date.now() + 60_000),
      });
    }

    it("refuses a supervisor announcing another protocol version", async () => {
      // A v2 image has no `cogmo_skills_runtime.abi`, which the dependency scripts run.
      const bundle = buildFakeSandbox();
      silentSupervisor(bundle);
      bundle.stdout.write(`${JSON.stringify({ type: "supervisor_ready", protocolVersion: 2 })}\n`);

      await expect(create(bundle)).rejects.toThrow(
        /supervisor speaks protocol v2; this Cogmo requires v10 — use the skills image matching this Cogmo version/,
      );
      expect(bundle.execDisposeCalls.count).toBe(1);
      expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
    });

    it("refuses an image whose supervisor never announces a protocol", async () => {
      vi.useFakeTimers();
      try {
        const bundle = buildFakeSandbox();
        silentSupervisor(bundle);
        const created = create(bundle);
        const outcome = expect(created).rejects.toThrow(
          /did not announce protocol v10 within 30s; a skills image without the handshake never does/,
        );
        await vi.advanceTimersByTimeAsync(30_000);
        await outcome;
        expect(bundle.execDisposeCalls.count).toBe(1);
        expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives up a supervisor whose launch never settles, and removes its session", async () => {
      vi.useFakeTimers();
      try {
        const bundle = buildFakeSandbox();
        vi.mocked(bundle.session.execStreaming).mockReturnValue(new Promise(() => {}));
        const outcome = expect(create(bundle)).rejects.toThrow("timed out after 30000ms");
        await vi.advanceTimersByTimeAsync(30_000);
        await outcome;
        expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops a launch that settles after it was given up", async () => {
      vi.useFakeTimers();
      try {
        const bundle = buildFakeSandbox();
        const deleting = Promise.withResolvers<void>();
        vi.mocked(bundle.sandbox.delete).mockReturnValue(deleting.promise);
        const launch = Promise.withResolvers<ExecStreamingHandle>();
        vi.mocked(bundle.session.execStreaming).mockReturnValue(launch.promise);
        const outcome = expect(create(bundle)).rejects.toThrow("timed out after 30000ms");
        await vi.advanceTimersByTimeAsync(30_000);

        const late = mock<ExecStreamingHandle>();
        late.dispose.mockResolvedValue();
        launch.resolve(late);
        await vi.advanceTimersByTimeAsync(0);
        expect(late.dispose).toHaveBeenCalledOnce();
        deleting.resolve();
        await outcome;
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses a supervisor that sends a task frame before announcing", async () => {
      const bundle = buildFakeSandbox();
      silentSupervisor(bundle);
      bundle.stdout.write(taskResultLine("t-early", null));

      await expect(create(bundle)).rejects.toThrow(
        /supervisor sent task_result before supervisor_ready/,
      );
      expect(bundle.execDisposeCalls.count).toBe(1);
      expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
    });

    it("refuses a supervisor whose first frame is malformed at once", async () => {
      vi.useFakeTimers();
      try {
        const bundle = buildFakeSandbox();
        silentSupervisor(bundle);
        bundle.stdout.write(`${JSON.stringify({ type: "supervisor_ready" })}\n`);
        let outcome: unknown;
        const created = create(bundle).catch((e: unknown) => {
          outcome = e;
        });
        await vi.advanceTimersByTimeAsync(0);
        // Refused on the frame itself, not at the handshake deadline.
        expect(String(outcome)).toMatch(
          /supervisor sent a malformed frame before supervisor_ready/,
        );
        await created;
        expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses a supervisor that exits before announcing", async () => {
      const bundle = buildFakeSandbox();
      silentSupervisor(bundle);
      bundle.stdout.end();

      await expect(create(bundle)).rejects.toThrow(/supervisor exited before announcing/);
      expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
    });

    it("reports a handshake the host cut short as closed, not as the supervisor exiting", async () => {
      const bundle = buildFakeSandbox();
      silentSupervisor(bundle);
      const lifetime = new AbortController();
      const created = ContainerSkillWorker.create({
        workerId: "w-closed",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
        signal: lifetime.signal,
      });
      await vi.waitFor(() => expect(bundle.session.execStreaming).toHaveBeenCalled());
      lifetime.abort(new Error("pool disposed"));

      await expect(created).rejects.toThrow(
        /host closed the supervisor's channel before it announced: pool disposed/,
      );
      expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
    });
  });

  describe("state transitions", () => {
    it("tryAcquire flips idle → busy and rejects when not idle", async () => {
      const { sandbox } = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-3",
        sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(w.tryAcquire().isOk()).toBe(true);
      expect(w.state).toBe("busy");
      expect(w.tryAcquire().isErr()).toBe(true);
    });

    it("release flips busy → idle (and is a no-op from any other state)", async () => {
      const { sandbox } = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-4",
        sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.release();
      expect(w.state).toBe("idle");
      w.tryAcquire();
      w.release();
      expect(w.state).toBe("idle");
      w.retire();
      w.release();
      expect(w.state).toBe("dead");
    });

    it("retire makes the worker dead; idempotent; no-op once disposed", async () => {
      const { sandbox } = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-5",
        sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.retire();
      expect(w.state).toBe("dead");
      w.retire();
      expect(w.state).toBe("dead");
      await w.dispose();
      w.retire();
      expect(w.state).toBe("disposed");
    });
  });

  describe("invoke", () => {
    it("rejects when called outside busy state", async () => {
      const { sandbox } = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-6",
        sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(w.invoke(invokeParams("t-1"))).rejects.toThrow(
        /ContainerSkillWorker.invoke: cannot invoke on a worker that is idle: acquire it first/,
      );
    });

    it("happy path: increments taskCount, returns task_result, stays busy", async () => {
      const bundle = buildFakeSandbox();
      autoRespond(bundle, { ok: true, output: { x: 1 } });
      const w = await ContainerSkillWorker.create({
        workerId: "w-7",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });

      expect(w.tryAcquire().isOk()).toBe(true);
      const r = await w.invoke(invokeParams("t-7"));
      expect(r).toMatchObject({ ok: true, output: { x: 1 }, workerReusable: true });
      expect(w.taskCount).toBe(1);
      // Pool — not the worker — calls release; worker stays busy.
      expect(w.state).toBe("busy");
    });

    it("asks the gate before sending the task, and sends nothing it withholds", async () => {
      const bundle = buildFakeSandbox();
      autoRespond(bundle, { ok: true, output: { x: 1 } });
      const sent: TaskInvoke[] = [];
      bundle.stdin.on("data", (chunk: Buffer) => sent.push(...taskInvokesIn(chunk)));
      const w = await ContainerSkillWorker.create({
        workerId: "w-gate",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      const dispatch = vi.fn<DispatchGate>(async () => {
        // Asked before the frame goes out.
        expect(sent).toEqual([]);
        return { kind: "withhold" };
      });

      const r = await w.invoke({ ...invokeParams("t-gate"), dispatch });

      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(r).toEqual({ ...withheldOutcome(), workerReusable: true });
      expect(sent).toEqual([]);
      // Nothing ran: the worker took no task and stays leased for its caller.
      expect(w.taskCount).toBe(0);
      expect(w.state).toBe("busy");
    });

    it("fails the task unsent when the worker dies while its gate writes the dispatch", async () => {
      const bundle = buildFakeSandbox();
      const sent: TaskInvoke[] = [];
      bundle.stdin.on("data", (chunk: Buffer) => sent.push(...taskInvokesIn(chunk)));
      const w = await ContainerSkillWorker.create({
        workerId: "w-gate-dies",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      const dispatch = vi.fn<DispatchGate>(async () => {
        w.retire();
        return { kind: "send" };
      });

      const r = await w.invoke({ ...invokeParams("t-gate-dies"), dispatch });

      assert(!r.ok);
      // Nothing was sent, so nothing ran: not the `result_lost` a sent task gets.
      expect(r.errorKind).toBe("runtime_unavailable");
      expect(sent).toEqual([]);
    });

    it("supervisor-emitted error keeps the worker reusable (supervisor still alive)", async () => {
      // The supervisor handles a wall-clock kill itself and emits the
      // wall_clock_exceeded task_result; the supervisor process stays alive
      // and ready for the next task.
      const bundle = buildFakeSandbox();
      autoRespond(bundle, {
        ok: false,
        errorKind: "wall_clock_exceeded",
        error: "wall_clock_exceeded",
      });
      const w = await ContainerSkillWorker.create({
        workerId: "w-walltime",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      const r = await w.invoke(invokeParams("t-wt"));
      expect(r).toMatchObject({
        ok: false,
        errorKind: "wall_clock_exceeded",
        error: "wall_clock_exceeded",
        workerReusable: true,
      });
      expect(w.state).toBe("busy");
    });

    it("`isolation: recycle` retires the worker after the task runs", async () => {
      const bundle = buildFakeSandbox();
      autoRespond(bundle, { ok: true, output: null });
      const w = await ContainerSkillWorker.create({
        workerId: "w-recycle",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      const r = await w.invoke({ ...invokeParams("t-r"), isolation: "recycle" });
      assert(r.ok);
      expect(r.workerReusable).toBe(false);
      expect(w.state).toBe("dead");
    });

    describe("with dependencies", () => {
      const DEPS = { lockfileHash: LOCKFILE_HASH, lockfileContents: "httpx==0.27.0\n" };
      const VOLUME = "cogmo-skills-venvs";

      /**
       * A leased worker that finds its venv as `ready` says and answers each
       * task, on a sandbox whose populate sessions play `install`; `events`
       * holds what happened in order.
       */
      async function leasedWith(opts: {
        ready: () => Promise<boolean>;
        install?: ExecScript;
        volume?: string;
      }) {
        const bundle = buildFakeSandbox();
        const events: string[] = [];
        const sent: TaskInvoke[] = [];
        bundle.stdin.on("data", (chunk: Buffer) => {
          for (const invoke of taskInvokesIn(chunk)) {
            events.push("dispatch");
            sent.push(invoke);
            bundle.stdout.write(taskResultLine(invoke.id, { ok: 1 }));
            bundle.stdout.write(taskExited(invoke.id));
          }
        });
        vi.mocked(bundle.session.exec).mockImplementation(async () => {
          events.push("look");
          const exitCode = (await opts.ready()) ? 0 : 1;
          return { stdout: "", stderr: "", exitCode, wallTimeSeconds: 0, truncated: false };
        });
        const installer = mock<SandboxSession>();
        const installs: { cmd: readonly string[]; stdin: string }[] = [];
        installer.execStreaming.mockImplementation(async (cmd, execOpts) => {
          events.push("install");
          const entry = { cmd, stdin: "" };
          installs.push(entry);
          return fakeExec(opts.install ?? { exitCode: 0 }, execOpts?.signal, (input) => {
            entry.stdin = input;
          });
        });
        vi.mocked(bundle.sandbox.create).mockImplementation(async (spec) =>
          spec.dependencyCache?.readOnly === false ? installer : bundle.session,
        );
        vi.mocked(bundle.sandbox.delete).mockImplementation(async (session) => {
          events.push(session === installer ? "installer deleted" : "worker deleted");
        });
        const worker = await ContainerSkillWorker.create({
          workerId: "w-deps",
          sandbox: bundle.sandbox,
          image: "cogmo-skills:test",
          expiresAt: new Date(Date.now() + 60_000),
          depsCacheVolumeName: opts.volume ?? VOLUME,
        });
        worker.tryAcquire()._unsafeUnwrap();
        return { bundle, worker, events, sent, installs };
      }

      it("installs a missing venv in a session of its own, gone before the task is sent", async () => {
        const { bundle, worker, events, sent, installs } = await leasedWith({
          ready: async () => false,
        });

        const r = await worker.invoke({ ...invokeParams("t-deps"), deps: DEPS });

        expect(r).toMatchObject({ ok: true, workerReusable: true });
        expect(events).toEqual(["look", "install", "installer deleted", "dispatch"]);
        const [, installSpec] = vi.mocked(bundle.sandbox.create).mock.calls.map(([spec]) => spec);
        expect(installSpec).toMatchObject({
          network: "bridge",
          dockerSocket: false,
          dependencyCache: { volume: VOLUME, readOnly: false },
        });
        // The populate script alone, on the lockfile, under the session's own tmp name.
        expect(installs).toEqual([
          {
            cmd: ["sh", "-c", expect.any(String), "populate", LOCKFILE_HASH, installSpec?.taskId],
            stdin: DEPS.lockfileContents,
          },
        ]);
        // Nothing but the supervisor ran on the worker itself.
        expect(bundle.session.execStreaming).toHaveBeenCalledTimes(1);
        expect(sent).toMatchObject([{ lockfileHash: LOCKFILE_HASH, run: { id: "t-deps" } }]);
      });

      it("starts no session for a venv that is there", async () => {
        const { bundle, worker, events, sent } = await leasedWith({ ready: async () => true });

        const r = await worker.invoke({ ...invokeParams("t-hit"), deps: DEPS });

        expect(r.ok).toBe(true);
        expect(events).toEqual(["look", "dispatch"]);
        expect(bundle.sandbox.create).toHaveBeenCalledTimes(1);
        expect(sent[0]?.lockfileHash).toBe(LOCKFILE_HASH);
      });

      it("installs when it cannot look for the venv", async () => {
        const { worker, events } = await leasedWith({
          ready: () => Promise.reject(new Error("exec failed")),
        });

        expect((await worker.invoke({ ...invokeParams("t-look"), deps: DEPS })).ok).toBe(true);
        expect(events).toEqual(["look", "install", "installer deleted", "dispatch"]);
      });

      it("a failed install sends no task and leaves the worker for the next", async () => {
        const { worker, events } = await leasedWith({
          ready: async () => false,
          install: { stderr: "error: hash mismatch on httpx-0.27.0\n", exitCode: 1 },
        });
        const dispatch = sendingGate();

        const r = await worker.invoke({ ...invokeParams("t-fail"), dispatch, deps: DEPS });

        expect(r).toEqual({
          ok: false,
          errorKind: "dependency_unavailable",
          error: "skill_venv_populate_failed: error: hash mismatch on httpx-0.27.0",
          workerReusable: true,
        });
        expect(dispatch).not.toHaveBeenCalled();
        expect(events).toEqual(["look", "install", "installer deleted"]);
        expect(worker.taskCount).toBe(0);
        worker.release()._unsafeUnwrap();
        expect(worker.state).toBe("idle");
        worker.tryAcquire()._unsafeUnwrap();
        expect((await worker.invoke(invokeParams("t-next"))).ok).toBe(true);
      });

      it("stops an install its worker dies under, and fails the task as a value", async () => {
        const { bundle, worker, events, installs } = await leasedWith({
          ready: async () => false,
          install: { hang: true },
        });
        const dispatch = sendingGate();

        const pending = worker.invoke({ ...invokeParams("t-death"), dispatch, deps: DEPS });
        await vi.waitFor(() => expect(installs[0]?.stdin).toBe(DEPS.lockfileContents));
        bundle.stdout.end();

        expect(await pending).toEqual({
          ok: false,
          errorKind: "runtime_unavailable",
          error: "dispatcher_error: worker is dead: worker closed its output",
          workerReusable: false,
        });
        expect(events).toEqual(["look", "install", "installer deleted"]);
        expect(dispatch).not.toHaveBeenCalled();
      });

      it("installs nothing without a volume to install on", async () => {
        const bundle = buildFakeSandbox();
        const worker = await ContainerSkillWorker.create({
          workerId: "w-no-volume",
          sandbox: bundle.sandbox,
          image: "cogmo-skills:test",
          expiresAt: new Date(Date.now() + 60_000),
        });
        worker.tryAcquire()._unsafeUnwrap();
        vi.mocked(bundle.session.exec).mockRejectedValue(new Error("no such directory"));

        expect(await worker.invoke({ ...invokeParams("t-none"), deps: DEPS })).toEqual({
          ok: false,
          errorKind: "dependency_unavailable",
          error: "skill_venv_transport_failed: the worker mounts no venv volume",
          workerReusable: true,
        });
        expect(bundle.sandbox.create).toHaveBeenCalledTimes(1);
      });
    });

    it("fails a task on a worker that died after its lease as a value, populating nothing", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-dead-leased",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      bundle.stdout.end();
      await w.dead;

      const dispatch = sendingGate();
      const r = await w.invoke({
        ...invokeParams("t-dead"),
        deps: { lockfileHash: LOCKFILE_HASH, lockfileContents: "httpx==0.27.0\n" },
        dispatch,
      });

      // Not dispatched: the dead worker fails the task unsent.
      expect(dispatch).not.toHaveBeenCalled();

      expect(r).toEqual({
        ok: false,
        errorKind: "runtime_unavailable",
        error: "dispatcher_error: worker is dead: worker closed its output",
        workerReusable: false,
      });
      // Only the supervisor was ever started, and no populate session.
      expect(bundle.session.execStreaming).toHaveBeenCalledTimes(1);
    });

    it("returns only once the supervisor confirms the task's processes exited", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-exit",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      vi.useFakeTimers();
      try {
        let settled = false;
        const pending = w.invoke(invokeParams("t-exit")).then((r) => {
          settled = true;
          return r;
        });
        await vi.advanceTimersByTimeAsync(0);
        bundle.stdout.write(taskResultLine("t-exit", 1));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled).toBe(false);

        bundle.stdout.write(taskExited("t-exit"));
        await expect(pending).resolves.toMatchObject({ ok: true, output: 1, workerReusable: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a delivered result when the supervisor's output closes before task_exited", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-eof",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      const pending = w.invoke(invokeParams("t-eof"));
      await new Promise((r) => setImmediate(r));
      bundle.stdout.write(taskResultLine("t-eof", 1));
      bundle.stdout.end();

      await expect(pending).resolves.toEqual({ ok: true, output: 1, workerReusable: false });
      expect(w.state).toBe("dead");
    });

    it("fails the task when the supervisor's output closes before its result", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-eof-early",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      const pending = w.invoke(invokeParams("t-eof-early"));
      await new Promise((r) => setImmediate(r));
      bundle.stdout.end();

      await expect(pending).resolves.toMatchObject({
        ok: false,
        errorKind: "result_lost",
        error: expect.stringMatching(/worker closed its output/),
        workerReusable: false,
      });
      expect(w.state).toBe("dead");
    });

    it("fails the task as a value when its exec's socket fails, with nothing left unhandled", async () => {
      const uncaught = vi.fn();
      process.on("uncaughtException", uncaught);
      try {
        const bundle = buildFakeSandbox();
        const w = await ContainerSkillWorker.create({
          workerId: "w-socket-error",
          sandbox: bundle.sandbox,
          image: "cogmo-skills:test",
          expiresAt: new Date(Date.now() + 60_000),
        });
        w.tryAcquire();
        const pending = w.invoke(invokeParams("t-socket-error"));
        await new Promise((r) => setImmediate(r));
        // The sandbox forwards an exec socket error to both demuxed streams.
        const reset = new Error("read ECONNRESET");
        bundle.stdout.destroy(reset);
        bundle.stderr.destroy(reset);

        await expect(pending).resolves.toMatchObject({
          ok: false,
          errorKind: "result_lost",
          error: expect.stringMatching(/read ECONNRESET/),
          workerReusable: false,
        });
        await new Promise((r) => setImmediate(r));
        expect(uncaught).not.toHaveBeenCalled();
      } finally {
        process.off("uncaughtException", uncaught);
      }
    });

    it("keeps a delivered result when the host watchdog fires before task_exited", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-hung-after",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      vi.useFakeTimers();
      try {
        const pending = w.invoke({ ...invokeParams("t-hung-after"), wallClockS: 1 });
        await vi.advanceTimersByTimeAsync(0);
        bundle.stdout.write(taskResultLine("t-hung-after", 1));
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(pending).resolves.toEqual({ ok: true, output: 1, workerReusable: false });
      } finally {
        vi.useRealTimers();
      }
      expect(w.state).toBe("dead");
    });

    it("retires itself when its supervisor dies while idle", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-idle-death",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      bundle.stdout.end();
      await new Promise((r) => setImmediate(r));

      expect(w.state).toBe("dead");
      expect(w.tryAcquire().isErr()).toBe(true);
    });

    it("does not serve the previous task's late ctx_call with the next task's handler", async () => {
      const bundle = buildFakeSandbox();
      bundle.stdin.on("data", (chunk: Buffer) => {
        for (const invoke of taskInvokesIn(chunk)) {
          if (invoke.id === "t-B") {
            // Task A's code is still running and calls ctx while B is in flight.
            bundle.stdout.write(
              `${JSON.stringify({ type: "ctx_call", id: "ctx-late", taskId: "t-A", method: "secrets.get", args: { name: "token" } })}\n`,
            );
          }
          bundle.stdout.write(taskResultLine(invoke.id, invoke.id));
          bundle.stdout.write(taskExited(invoke.id));
        }
      });
      const w = await ContainerSkillWorker.create({
        workerId: "w-late",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const handlerA = mock<CtxHandler>();
      const handlerB = mock<CtxHandler>();

      w.tryAcquire();
      await w.invoke({ ...invokeParams("t-A"), ctxHandler: handlerA });
      w.release();
      w.tryAcquire();
      await w.invoke({ ...invokeParams("t-B"), ctxHandler: handlerB });

      expect(handlerA.handle).not.toHaveBeenCalled();
      expect(handlerB.handle).not.toHaveBeenCalled();
    });

    it("host watchdog fires when supervisor never replies (the worker dies)", async () => {
      // Supervisor stub never writes a task_result. The host-side watchdog
      // (= wallClockS + 14s grace) fires; worker reports
      // `supervisor_unresponsive` and dies.
      const bundle = buildFakeSandbox();
      // No autoRespond — stub stays silent.
      const w = await ContainerSkillWorker.create({
        workerId: "w-hung",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      w.tryAcquire();
      vi.useFakeTimers();
      try {
        const pending = w.invoke({ ...invokeParams("t-hung"), wallClockS: 1 });
        await vi.advanceTimersByTimeAsync(14_999);
        let settled = false;
        void pending.then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({
          ok: false,
          errorKind: "result_lost",
          error: "supervisor_unresponsive",
          workerReusable: false,
        });
      } finally {
        vi.useRealTimers();
      }
      expect(w.state).toBe("dead");
    });
  });

  describe("dispose", () => {
    it("closes dispatcher, calls exec.dispose, calls sandbox.delete; idempotent", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-10",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      await w.dispose();
      expect(bundle.execDisposeCalls.count).toBe(1);
      expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
      expect(w.state).toBe("disposed");
      await w.dispose();
      expect(bundle.sandbox.delete).toHaveBeenCalledTimes(1);
      expect(bundle.execDisposeCalls.count).toBe(1);
    });

    it("swallows sandbox.delete failures during dispose", async () => {
      const { sandbox } = buildFakeSandbox();
      vi.mocked(sandbox.delete).mockRejectedValue(new Error("daemon vanished"));
      const w = await ContainerSkillWorker.create({
        workerId: "w-11",
        sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(w.dispose()).resolves.toBeUndefined();
      expect(w.state).toBe("disposed");
    });

    it("swallows exec.dispose failures during dispose", async () => {
      // Same as above but the exec handle's dispose is what fails. Worker
      // logs and continues; sandbox.delete still runs. Pins the
      // "dispose is best-effort" contract.
      const bundle = buildFakeSandbox();
      // Re-create the session with a failing exec.dispose. Ugly because
      // execDisposeCalls is wired in buildFakeSandbox; just override.
      const failingStdout = new PassThrough();
      failingStdout.write(`${SUPERVISOR_READY}\n`);
      const failingExec: ExecStreamingHandle = {
        stdin: new PassThrough(),
        stdout: failingStdout,
        stderr: new PassThrough(),
        exited: Promise.resolve(ok({ exitCode: 0 })),
        wait: async () => ({ exitCode: 0 }),
        dispose: async () => {
          throw new Error("exec dispose failed");
        },
      };
      vi.mocked(bundle.session.execStreaming).mockResolvedValue(failingExec);

      const w = await ContainerSkillWorker.create({
        workerId: "w-exec-fail",
        sandbox: bundle.sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(w.dispose()).resolves.toBeUndefined();
      expect(w.state).toBe("disposed");
      // sandbox.delete still ran despite exec.dispose throwing.
      expect(bundle.sandbox.delete).toHaveBeenCalled();
    });
  });

  describe("death", () => {
    it("resolves dead the moment its supervisor goes away", async () => {
      const bundle = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-dead",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
      });
      bundle.stdout.end();
      await expect(w.dead).resolves.toEqual({
        cause: "worker",
        reason: expect.stringMatching(/worker closed its output/),
      });
    });

    it("dies when its signal aborts, closing the supervisor's stdin", async () => {
      const bundle = buildFakeSandbox();
      const lifetime = new AbortController();
      const w = await ContainerSkillWorker.create({
        workerId: "w-signal",
        sandbox: bundle.sandbox,
        image: "cogmo-skills:test",
        expiresAt: new Date(Date.now() + 60_000),
        signal: lifetime.signal,
      });
      lifetime.abort(new Error("pool disposed"));
      await expect(w.dead).resolves.toEqual({ cause: "host", reason: "pool disposed" });
      expect(w.state).toBe("dead");
      expect(bundle.stdin.writableEnded).toBe(true);
    });

    it("creates nothing once its signal has aborted", async () => {
      const bundle = buildFakeSandbox();
      await expect(
        ContainerSkillWorker.create({
          workerId: "w-aborted",
          sandbox: bundle.sandbox,
          image: "cogmo-skills:test",
          expiresAt: new Date(Date.now() + 60_000),
          signal: AbortSignal.abort(new Error("pool disposed")),
        }),
      ).rejects.toThrow(/pool disposed/);
      expect(bundle.sandbox.ensureImagePresent).not.toHaveBeenCalled();
      expect(bundle.sandbox.create).not.toHaveBeenCalled();
    });

    it("stops a spawn whose signal aborts while its container is created, and deletes it", async () => {
      const bundle = buildFakeSandbox();
      const lifetime = new AbortController();
      vi.mocked(bundle.sandbox.create).mockImplementation(async () => {
        lifetime.abort(new Error("pool disposed"));
        return bundle.session;
      });
      await expect(
        ContainerSkillWorker.create({
          workerId: "w-aborting",
          sandbox: bundle.sandbox,
          image: "cogmo-skills:test",
          expiresAt: new Date(Date.now() + 60_000),
          signal: lifetime.signal,
        }),
      ).rejects.toThrow(/pool disposed/);
      expect(bundle.session.execStreaming).not.toHaveBeenCalled();
      expect(bundle.sandbox.delete).toHaveBeenCalledWith(bundle.session);
    });
  });

  describe("clocks", () => {
    it("idleMs and ageMs clamp at zero for clocks that go backwards", async () => {
      const { sandbox } = buildFakeSandbox();
      const w = await ContainerSkillWorker.create({
        workerId: "w-12",
        sandbox,
        image: "python:3.14-slim",
        expiresAt: new Date(Date.now() + 60_000),
      });
      const past = Date.now() - 10_000;
      expect(w.idleMs(past)).toBe(0);
      expect(w.ageMs(past)).toBe(0);
    });
  });
});
