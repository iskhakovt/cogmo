import { pipeline, type Readable } from "node:stream";
import { err, ok, type Result } from "neverthrow";
import split2 from "split2";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type {
  ExecStreamingHandle,
  ResourceLimits,
  SandboxSession,
  SessionSandbox,
} from "../../sandbox/index.js";
import { loggableError } from "../../util/loggable-error.js";
import { ensureVenvPopulated, isVenvReady } from "../deps.js";
import {
  type CtxHandler,
  Dispatcher,
  type GateOutcome,
  unreportedTaskKind,
} from "../dispatcher.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import type { EgressMask } from "../egress/credential.js";
import {
  type DispatchGate,
  fromTaskResult,
  SUPERVISOR_PROTOCOL_VERSION,
  type TaskInvoke,
  type TaskOutcome,
  type TaskRun,
  withheldOutcome,
} from "../protocol.js";
import { timeoutSignal } from "../wall-clock.js";
import type { Death, StartFailure, TaskFailure, WorkerFrame } from "../worker-state.js";
import { DEFAULT_RESOURCE_LIMITS } from "./host.js";
import { asTaskUser, taskIsolation } from "./task-isolation.js";
import { createNdjsonTransport } from "./transport.js";

/**
 * Entry point for the python supervisor. Resolves to the
 * `cogmo_skills_runtime` package's `__main__.py` (which calls
 * `supervisor.main()`). Installed into the cogmo-skills image's venv at
 * build time — the source lives in `images/skills/src/cogmo_skills_runtime/`,
 * not in this TS bundle. See `images/skills/Dockerfile`.
 *
 * `-I` keeps the cwd off `sys.path`. The exec runs in `$HOME`, which a task
 * can write, and every task forks from this process, so with `-m` alone a
 * `csv.py` there would shadow the standard library's. It also ignores
 * `PYTHON*` variables, `-u` standing in for the image's `PYTHONUNBUFFERED`;
 * user site is already off in the venv.
 */
const SUPERVISOR_CMD = ["python3", "-I", "-u", "-m", "cogmo_skills_runtime"] as const;

const log = logger.child({ component: "skills.worker.container" });

/**
 * The longest line of the supervisor's stderr that is logged behind the egress
 * proxy, in characters of its decoded text, line break left out. A longer one
 * is dropped whole.
 */
const MAX_STDERR_LINE_CHARS = 64 * 1024;
/**
 * split2 stops buffering a line past `maxLength`, counting a carriage return
 * whose line feed is still to come, but passes on one whose end is in the same
 * read, so `drainStderr` checks each line too. Named, since split2's types
 * leave `skipOverflow` out and a literal argument may not add it.
 */
const STDERR_LINES = { maxLength: MAX_STDERR_LINE_CHARS + 1, skipOverflow: true };

/** A worker as the pool sees it: its channel's state, or `disposed` once its teardown has started. */
export type WorkerStatus = "idle" | "busy" | "dead" | "disposed";

export interface ContainerSkillWorkerOptions {
  /** Stable identifier — also doubles as the sandbox `taskId` for label/lineage. */
  workerId: string;
  sandbox: SessionSandbox;
  image: string;
  /** Optional per-skill overrides; merged on top of `DEFAULT_RESOURCE_LIMITS`. */
  resourceLimits?: Partial<ResourceLimits>;
  /**
   * `expiresAt` passed to the sandbox at session creation. The reaper uses
   * this as a backstop — we never want a crashed Cogmo to leave a worker
   * container alive forever. Should be ≥ recycle ceiling so the reaper
   * doesn't fight the pool's own recycle policy. The pool computes this
   * (recycle ceiling + small buffer); workers don't need to know the policy.
   */
  expiresAt: Date;
  /**
   * Named Docker volume mounted at `/skill-venvs`. Threaded to the
   * sandbox `SessionSpec.depsCacheVolume`. The pool passes the same
   * value to every worker so a venv populated by one worker is reused
   * by every other worker and survives recycle. Without it the worker can
   * install nothing: its root is read-only.
   */
  depsCacheVolumeName?: string;
  /**
   * The container's one way out: it is created with no network and a socket
   * to the egress proxy. Without it, the container has the bridge network.
   */
  egress?: ContainerEgress;
  /** Aborting it stops a `create` in progress, or closes a live worker's channel. */
  signal?: AbortSignal;
}

/**
 * Buffer added on top of the per-task `wallClockS` for the host-side
 * deadline. Inside the container the task's relay enforces the wall clock;
 * the supervisor kills an unresponsive relay 2 s later (reaping it takes up
 * to 2 s), spends up to 2 s clearing the task's processes and 2 s emptying
 * what the task could write (reaping a stuck wipe takes up to 2 s more), and
 * gives the egress bridge 2 s to drop the task's connections before
 * `task_exited`. This is the safety net for a supervisor that itself hung or
 * was stopped.
 */
const SUPERVISOR_GRACE_S = 14;

/**
 * How long a freshly spawned supervisor has to announce `supervisor_ready`.
 * Python starts in well under a second.
 */
const SUPERVISOR_READY_TIMEOUT_MS = 30_000;

/** The supervisor's first frame must announce `SUPERVISOR_PROTOCOL_VERSION`. */
function acceptSupervisorReady(first: WorkerFrame): Result<void, string> {
  return match(first)
    .with({ type: "supervisor_ready", protocolVersion: SUPERVISOR_PROTOCOL_VERSION }, () =>
      ok(undefined),
    )
    .with({ type: "supervisor_ready" }, ({ protocolVersion }) =>
      err(
        `supervisor speaks protocol v${protocolVersion}; this Cogmo requires v${SUPERVISOR_PROTOCOL_VERSION} — use the skills image matching this Cogmo version`,
      ),
    )
    .with({ type: "malformed" }, ({ issues }) =>
      err(`supervisor sent a malformed frame before supervisor_ready (${issues.join("; ")})`),
    )
    .otherwise(({ type }) => err(`supervisor sent ${type} before supervisor_ready`));
}

function describeStartFailure(failure: StartFailure): string {
  return match(failure)
    .with({ kind: "refused" }, ({ reason }) => reason)
    .with(
      { kind: "timed_out" },
      () =>
        `supervisor did not announce protocol v${SUPERVISOR_PROTOCOL_VERSION} within ${SUPERVISOR_READY_TIMEOUT_MS / 1000}s; a skills image without the handshake never does`,
    )
    .with({ kind: "ended" }, ({ reason }) => `supervisor exited before announcing: ${reason}`)
    .with(
      { kind: "closed" },
      ({ reason }) => `the host closed the supervisor's channel before it announced: ${reason}`,
    )
    .exhaustive();
}

/**
 * A task that delivered no result: the supervisor's or the channel's
 * failure, since the relay reports the skill's own. Once the task was sent
 * its body may have acted, so it is `result_lost`; a task a dead worker
 * never sent is `runtime_unavailable`.
 */
function taskFailureOutcome(
  failure: TaskFailure,
  gate: Exclude<GateOutcome, { kind: "withhold" }>,
): TaskOutcome {
  const error = match(failure)
    .with({ kind: "timed_out" }, () => "supervisor_unresponsive")
    .with({ kind: "failed" }, ({ reason }) => `dispatcher_error: ${reason}`)
    .with({ kind: "exited_without_result" }, () => "task_exited_without_result")
    .exhaustive();
  return { ok: false, errorKind: unreportedTaskKind(gate), error };
}

/**
 * `outcome` with the task's egress credential masked: an HTTP client's error
 * can quote its proxy URL, and a skill can return its environment.
 */
function withoutCredential(outcome: TaskOutcome, mask: EgressMask): TaskOutcome {
  return {
    ...outcome,
    ...("output" in outcome && { output: mask.json(outcome.output) }),
    ...("error" in outcome && { error: mask.text(outcome.error) }),
  };
}

/**
 * Drain the supervisor's stderr to the host log: its prints, tracebacks, and
 * what tasks write to theirs. Behind the egress proxy that can be a task's
 * environment, so it is logged by line, a credential cut in two not being
 * recognised, with the credentials of the two latest tasks hidden: the last
 * lines of one may arrive once the next was sent.
 *
 * Returns what to call with a task's mask before the task is sent. It ends the
 * line still pending, which would otherwise outlive the masks it needs.
 */
function drainStderr(
  stderr: Readable,
  workerId: string,
  behindEgress: boolean,
): (mask: EgressMask) => void {
  // A failing exec fails stderr along with stdout. Stdout's failure ends
  // the channel and settles any task; stderr's must not go unhandled, or
  // it crashes the process.
  const failed = (e: Error): void =>
    log.warn({ workerId, err: e.message }, "supervisor stderr failed");
  if (!behindEgress) {
    stderr.setEncoding("utf-8");
    stderr.on("data", (chunk: string) => log.debug({ workerId }, chunk.trimEnd()));
    stderr.on("error", failed);
    return () => {};
  }
  let masks: ReadonlyArray<EgressMask> = [];
  // Masked as it is split, so under the masks held when the line ended.
  const masked = (line: string): string | undefined =>
    line === "" || line.length > MAX_STDERR_LINE_CHARS
      ? undefined
      : masks.reduce((text, mask) => mask.text(text), line.trimEnd());
  const lines = split2(masked, STDERR_LINES);
  lines.on("data", (line: string) => log.debug({ workerId }, line));
  pipeline(stderr, lines, (e) => {
    if (e) failed(e);
  });
  return (mask) => {
    if (lines.writable) lines.write("\n");
    masks = [mask, ...masks.slice(0, 1)];
  };
}

export interface InvokeParams {
  taskId: string;
  run: TaskRun;
  /** Skill name — informational only; surfaced in logs and labels. */
  skillName: string;
  /** Source of `skill.py`. */
  body: string;
  inputs: unknown;
  /** Whether the manifest has a `network:` block, so the task needs the egress proxy. */
  networked: boolean;
  /** Wall-clock cap in seconds (`wallClockSOf`), the one `deadline_at` counts from. */
  wallClockS: number;
  /**
   * Manifest's isolation declaration. Threaded through to the supervisor
   * (via `task_invoke.isolation`) so the task process knows; on the host side, a
   * `recycle` task retires the worker once it completes, whatever its
   * outcome, and the pool replaces it.
   */
  isolation?: "subinterpreter" | "recycle";
  /**
   * Per-skill dependency artefacts. Both fields must be set together —
   * the worker calls `ensureVenvPopulated` before invoking and threads
   * the lockfile hash into `task_invoke.lockfileHash` so the
   * supervisor can construct the ABI-qualified venv path on its side.
   * Absent (or `null` lockfile hash) means the skill declared no
   * dependencies and runs against the stdlib and the runtime's pydantic.
   */
  deps?: {
    /** sha256 of `requirements.lock` at the skill's `git_sha`. */
    lockfileHash: string;
    /** Raw lockfile contents — fed to `uv pip sync` via stdin. */
    lockfileContents: string;
  };
  ctxHandler: CtxHandler;
  /** Asked immediately before `task_invoke` is sent; a withheld task is not sent. */
  dispatch: DispatchGate;
}

/**
 * A container task's outcome. `rusage` comes from the task process for every
 * normally-completing run (`runner.py` snapshots `getrusage(RUSAGE_SELF)`
 * just before emitting `task_result`), and is absent for synthesised results
 * — wall-clock kill, task process died, supervisor-hung watchdog, transport
 * errors — since none of those paths see the task's rusage.
 */
export type InvokeResult = TaskOutcome & {
  /**
   * True when the worker is safe to reuse for another task: the supervisor
   * confirmed the task's processes exited and the skill did not declare
   * `isolation: recycle`. When false the worker is already dead, and the
   * pool replaces it.
   */
  workerReusable: boolean;
};

/**
 * One container with a long-lived python supervisor process,
 * reused across many skill tasks. Owns the underlying `SandboxSession`,
 * an `ExecStreamingHandle` running the supervisor, and the `Dispatcher`
 * that drives the supervisor's channel. The supervisor stays alive across
 * tasks so common imports are paid only once; each task runs in fresh
 * processes forked from it, behind a per-task relay (see `supervisor.py`).
 * `invoke()` returns only once the supervisor's `task_exited` confirms
 * every process the task started is gone, or the worker has died.
 * `create()` refuses a supervisor that does not announce
 * `SUPERVISOR_PROTOCOL_VERSION`.
 *
 * `state` is the channel's state (`worker-state.ts`) as the pool sees it:
 * `idle`; `busy` while leased or running a task; `dead`; `disposed` once
 * its teardown has started.
 */
export class ContainerSkillWorker {
  readonly workerId: string;
  /**
   * Resolves once the worker can run no further task: with `host` when it
   * was retired or disposed, with `worker` when its supervisor went away,
   * hung or broke protocol.
   */
  readonly dead: Promise<Death>;
  /** Resolves once the worker is dead and no caller holds it: its container can go. */
  readonly disposable: Promise<void>;
  /** The CA generation active when the worker was created; null without an egress proxy. */
  readonly caGeneration: number | null;
  #egress: ContainerEgress | undefined;
  /** To call with a task's mask before the task is sent. */
  #maskStderr: (mask: EgressMask) => void;
  #sandbox: SessionSandbox;
  #session: SandboxSession;
  #exec: ExecStreamingHandle;
  #dispatcher: Dispatcher;
  #disposal: Promise<void> | undefined;
  #taskCount = 0;
  #lastUsedAtMs: number;
  #createdAtMs: number;

  private constructor(opts: {
    workerId: string;
    sandbox: SessionSandbox;
    session: SandboxSession;
    exec: ExecStreamingHandle;
    dispatcher: Dispatcher;
    egress: ContainerEgress | undefined;
    maskStderr: (mask: EgressMask) => void;
    caGeneration: number | null;
  }) {
    this.workerId = opts.workerId;
    this.caGeneration = opts.caGeneration;
    this.#egress = opts.egress;
    this.#maskStderr = opts.maskStderr;
    this.#sandbox = opts.sandbox;
    this.#session = opts.session;
    this.#exec = opts.exec;
    this.#dispatcher = opts.dispatcher;
    this.dead = opts.dispatcher.dead;
    this.disposable = opts.dispatcher.disposable;
    const now = Date.now();
    this.#lastUsedAtMs = now;
    this.#createdAtMs = now;
  }

  /**
   * Create the container, start its supervisor and wait for its handshake.
   * An aborted `signal` stops creation at its next step, tearing down
   * whatever it had set up.
   */
  static async create(opts: ContainerSkillWorkerOptions): Promise<ContainerSkillWorker> {
    const resourceLimits: ResourceLimits = {
      cpus: opts.resourceLimits?.cpus ?? DEFAULT_RESOURCE_LIMITS.cpus,
      memory_bytes: opts.resourceLimits?.memory_bytes ?? DEFAULT_RESOURCE_LIMITS.memory_bytes,
      pids: opts.resourceLimits?.pids ?? DEFAULT_RESOURCE_LIMITS.pids,
    };

    opts.signal?.throwIfAborted();
    await opts.sandbox.ensureImagePresent(opts.image);
    opts.signal?.throwIfAborted();

    // Like any other step of a create, one that fails throws.
    const wayOut = (await opts.egress?.session())?.match(
      (session) => session,
      ({ kind }) => {
        throw new Error(`the worker has no way out: ${kind}`);
      },
    );

    const session = await opts.sandbox.create({
      taskId: opts.workerId,
      image: opts.image,
      resourceLimits,
      expiresAt: opts.expiresAt,
      ...taskIsolation(resourceLimits.memory_bytes),
      // Behind the egress proxy, loopback and the session's socket are all
      // there is (design/skills.md → Egress proxy → One path). Without the
      // proxy, the populate and the skill's own clients need a network.
      ...(wayOut === undefined
        ? { network: "bridge" }
        : { network: "none", egressSocket: wayOut.egressSocket, env: wayOut.env }),
      // Container-tier skill code never reaches the Docker daemon.
      dockerSocket: false,
      ...(opts.depsCacheVolumeName !== undefined && {
        depsCacheVolume: { volumeName: opts.depsCacheVolumeName },
      }),
    });

    let exec: ExecStreamingHandle;
    try {
      opts.signal?.throwIfAborted();
      exec = await session.execStreaming([...SUPERVISOR_CMD], {
        attachStdin: true,
      });
    } catch (e) {
      // The container exists but its supervisor never started — tear the
      // session down so the container doesn't leak.
      await opts.sandbox.delete(session).catch((err: unknown) => {
        log.warn(
          { workerId: opts.workerId, err: loggableError(err) },
          "session.delete failed while cleaning up after failed exec",
        );
      });
      throw e;
    }
    if (!exec.stdin) {
      // attachStdin: true — unreachable at runtime, satisfies the type narrow.
      await opts.sandbox.delete(session).catch(() => {});
      throw new Error("exec returned without stdin despite attachStdin=true");
    }

    const maskStderr = drainStderr(exec.stderr, opts.workerId, opts.egress !== undefined);

    const opened = await Dispatcher.open({
      transport: createNdjsonTransport(exec.stdin, exec.stdout),
      handshake: acceptSupervisorReady,
      handshakeDeadline: timeoutSignal(SUPERVISOR_READY_TIMEOUT_MS),
      // From here the signal closes the channel, during the handshake too.
      ...(opts.signal !== undefined && { signal: opts.signal }),
      logContext: { workerId: opts.workerId },
    });
    if (opened.isErr()) {
      await exec.dispose().catch((e: unknown) => {
        log.warn(
          { workerId: opts.workerId, err: e instanceof Error ? e.message : String(e) },
          "exec.dispose failed while cleaning up after a refused supervisor",
        );
      });
      await opts.sandbox.delete(session).catch((e: unknown) => {
        log.warn(
          { workerId: opts.workerId, err: loggableError(e) },
          "session.delete failed while cleaning up after a refused supervisor",
        );
      });
      throw new Error(
        `skills worker ${opts.workerId} (${opts.image}): ${describeStartFailure(opened.error)}`,
      );
    }

    log.debug({ workerId: opts.workerId, image: opts.image }, "skills worker spawned");
    return new ContainerSkillWorker({
      workerId: opts.workerId,
      sandbox: opts.sandbox,
      session,
      exec,
      dispatcher: opened.value,
      egress: opts.egress,
      maskStderr,
      caGeneration: wayOut?.caGeneration ?? null,
    });
  }

  get state(): WorkerStatus {
    if (this.#disposal !== undefined) return "disposed";
    return match(this.#dispatcher.state)
      .returnType<WorkerStatus>()
      .with("idle", () => "idle")
      .with(P.union("starting", "leased", "running", "awaiting_exit"), () => "busy")
      .with("dead", () => "dead")
      .exhaustive();
  }

  get taskCount(): number {
    return this.#taskCount;
  }

  /** Wall-clock ms since this worker last finished (or started, if no tasks). */
  idleMs(now: number): number {
    return Math.max(0, now - this.#lastUsedAtMs);
  }

  /** Wall-clock ms since this worker was created. */
  ageMs(now: number): number {
    return Math.max(0, now - this.#createdAtMs);
  }

  /**
   * Run one task on this worker's supervisor. The caller must hold the
   * worker's lease (`tryAcquire`): a task needs the channel to itself. A
   * worker can die after its lease is taken; its task then fails as a
   * value, with nothing populated or sent. After the populate, and only on
   * a worker that takes the task, the dispatch gate is asked; a withheld
   * task returns without being sent or counted, the worker reusable.
   */
  async invoke(params: InvokeParams): Promise<InvokeResult> {
    const admission = this.#dispatcher.admission();
    if (admission.isErr()) {
      throw new Error(`ContainerSkillWorker.invoke: ${admission.error}`);
    }
    const { wallClockS } = params;

    if (admission.value.kind === "runs" && (await this.#lacksEgress(params))) {
      return {
        ok: false,
        errorKind: "egress_unavailable",
        error: "the egress proxy is not answering",
        workerReusable: true,
      };
    }

    // Ensure the skill's venv is populated before sending the task. The
    // populator is idempotent — second-and-later calls with the same
    // lockfile hash on the same worker no-op via the `.ready` marker.
    // Failure retires the worker: what the script left running or half
    // written in it is unknown.
    // A worker that dies during the populate is the dispatcher's to judge:
    // it admits the task again when it is sent, and fails it as a value.
    let lockfileHash: string | undefined;
    if (params.deps && admission.value.kind === "runs") {
      const populate = await ensureVenvPopulated({
        session: this.#session,
        lockfileHash: params.deps.lockfileHash,
        lockfileContents: params.deps.lockfileContents,
        workerId: this.workerId,
        // The volume and every venv on it belong to the task uid.
        wrapArgv: asTaskUser,
        ...(this.#egress && {
          egress: this.#egress.grant({ class: "populate", runId: params.run.id }),
        }),
      });
      if (populate.isErr()) {
        this.#taskCount += 1;
        this.#lastUsedAtMs = Date.now();
        this.retire();
        const error = `skill_venv_${populate.error.kind}: ${populate.error.message}`;
        // The proxy may have died since it was probed; uv sees only failed requests.
        const egressDied = this.#egress !== undefined && !(await this.#egress.healthy());
        return {
          ok: false,
          ...(egressDied
            ? {
                errorKind: "egress_unavailable",
                error: `the egress proxy is not answering; the install ended with: ${error}`,
              }
            : { errorKind: "dependency_unavailable", error }),
          workerReusable: false,
        };
      }
      lockfileHash = params.deps.lockfileHash;
    }

    const gate = await this.#dispatcher.gate(params.dispatch);
    return match(gate)
      .returnType<Promise<InvokeResult>>()
      .with({ kind: "withhold" }, async () => ({ ...withheldOutcome(), workerReusable: true }))
      .with({ kind: P.union("send", "not_admitted") }, (taken) =>
        this.#send(params, taken, { wallClockS, lockfileHash }),
      )
      .exhaustive();
  }

  /**
   * Whether the task needs the egress proxy and it is not answering: for the
   * skill's own requests, or to install dependencies the worker does not have.
   */
  async #lacksEgress({ networked, deps }: InvokeParams): Promise<boolean> {
    if (this.#egress === undefined || (!networked && deps === undefined)) return false;
    if (await this.#egress.healthy()) return false;
    if (networked || deps === undefined) return true;
    try {
      return !(await isVenvReady({
        session: this.#session,
        lockfileHash: deps.lockfileHash,
        wrapArgv: asTaskUser,
      }));
    } catch (e) {
      log.warn({ workerId: this.workerId, err: loggableError(e) }, "venv check failed");
      return true;
    }
  }

  /**
   * Send the task its gate let through, or let the dispatcher fail it on a
   * worker that died since its lease, and settle the worker's bookkeeping.
   */
  async #send(
    params: InvokeParams,
    gate: Exclude<GateOutcome, { kind: "withhold" }>,
    task: { wallClockS: number; lockfileHash: string | undefined },
  ): Promise<InvokeResult> {
    const { wallClockS, lockfileHash } = task;
    const egress = this.#egress?.grant({ class: "run", runId: params.run.id });
    if (egress !== undefined) this.#maskStderr(egress.mask);
    const invoke: TaskInvoke = {
      type: "task_invoke",
      id: params.taskId,
      run: params.run,
      skill: params.skillName,
      inputs: params.inputs,
      body: params.body,
      ...(params.isolation !== undefined && { isolation: params.isolation }),
      ...(lockfileHash !== undefined && { lockfileHash }),
      ...(egress && { env: egress.proxyEnv }),
      wallClockS,
    };

    const { result, exit } = await this.#dispatcher.invoke(invoke, {
      ctxHandler: params.ctxHandler,
      // The relay's wall clock fires first under normal conditions and
      // reports `wall_clock_exceeded` as the task's result; this deadline
      // passes only if the supervisor itself hung.
      deadline: timeoutSignal((wallClockS + SUPERVISOR_GRACE_S) * 1000),
    });
    this.#taskCount += 1;
    this.#lastUsedAtMs = Date.now();
    // `isolation: recycle` — the manifest declared the task can't share
    // state with another task on the same supervisor.
    const recycle = params.isolation === "recycle";
    if (recycle) this.retire();

    const workerReusable = exit.kind === "confirmed" && !recycle;
    return result.match(
      (delivered) => ({
        ...(egress
          ? withoutCredential(fromTaskResult(delivered), egress.mask)
          : fromTaskResult(delivered)),
        workerReusable,
      }),
      (failure) => ({ ...taskFailureOutcome(failure, gate), workerReusable }),
    );
  }

  /** Lease an idle worker for one task; errs with why any other can't be. */
  tryAcquire(): Result<void, string> {
    return this.#dispatcher.tryAcquire();
  }

  /**
   * Return a leased worker to idle once its task has exited; a dead one this
   * caller held becomes disposable. Errs with why if the caller holds nothing.
   */
  release(): Result<void, string> {
    return this.#dispatcher.release();
  }

  /**
   * Retire the worker: it takes no further task. Closes the supervisor's
   * channel (EOF on its stdin, so it exits cleanly); the container stays
   * until `dispose()`. Idempotent.
   */
  retire(): void {
    this.#dispatcher.close("retired");
  }

  /**
   * Tear down the worker. Closes the supervisor's channel, stops the
   * supervisor's exec, and deletes the sandbox session.
   * Idempotent.
   */
  dispose(): Promise<void> {
    this.#disposal ??= this.#teardown();
    return this.#disposal;
  }

  async #teardown(): Promise<void> {
    this.#dispatcher.close("disposed");
    // Stop the supervisor before deleting the session, so the delete does
    // not race an in-flight syscall. `dispose()` resolves once the exec's
    // teardown has stopped it or given up (`TEARDOWN_TIMEOUT_MS`, 10 s).
    try {
      await this.#exec.dispose();
    } catch (e) {
      log.debug(
        { workerId: this.workerId, err: e instanceof Error ? e.message : String(e) },
        "exec dispose error during worker disposal",
      );
    }
    await this.#sandbox.delete(this.#session).catch((e: unknown) => {
      log.warn(
        { workerId: this.workerId, err: loggableError(e) },
        "worker dispose: sandbox.delete failed",
      );
    });
  }
}
