# Sandbox

Sandbox infrastructure. Any Cogmo feature needing isolated execution uses this module. Active consumers: coding-delegation tasks (worktree-bearing, long-lived, see [coding-delegation.md](coding-delegation.md)) and skills container-tier (worktree-less, ephemeral Python subprocess workers, see [skills.md](skills.md)). Future consumers include untrusted MCP servers and one-off tool sandboxes.

## Purpose `[confirmed]`

Run arbitrary commands and downstream tooling in isolated environments. Two backend families share one abstraction:

- **Local-Docker** — task containers run directly against the host's Docker daemon, with a Cogmo proxy injecting policy at every container create. Userns boundary via a rootless daemon ([Runtime](#runtime-confirmed)).
- **Managed cloud** (Daytona) — task containers run in a third-party sandbox provider. Provider owns isolation and lifecycle; Cogmo drives via the provider's API. Decided for removal, which leaves Local-Docker as the only backend ([Daytona Removal](#daytona-removal)).

Both paths offer:

- **Strong isolation in the supported configuration** — userns on the local backend (a rootless daemon, checked at boot: [Runtime](#runtime-confirmed)), VM-class on managed backends.
- **One abstraction for downstream code** — the orchestrator, coding tool, and skills runner code against `SandboxClient` / `SandboxSession`, not against a specific provider.
- **Per-consumer images** — coding-delegation runs `cogmo/devbase` (with `claude-code` baked in); skills container-tier runs `python:3.14-slim` (or a Cogmo-baked successor) by manifest. Image is per-session, not per-backend.

On the local backend, tooling that drives Docker, such as testcontainers and `docker compose`, spawns host-visible siblings through the Cogmo proxy, which records each in a row the task's cascade reaps (Proxy Design → Child containers). Image builds are not supported there. On managed backends it spawns provider-internal siblings, and the provider's sandbox boundary is the policy boundary.

A unified policy plane across both backend families is a non-goal. Policy lives where it can be enforced — Cogmo's Docker proxy on local, the provider's sandbox boundary on managed.

## Backend Architecture `[confirmed]`

### Two interfaces

`SandboxClient` is the factory — owns provider config, mints sessions, performs lifecycle operations. `SandboxSession` is the handle — owns one running task environment, exposes exec / file / git operations. The split mirrors the [OpenAI Agents SDK](https://github.com/openai/openai-agents-js/tree/main/packages/agents-core/src/sandbox) shape, which uses the same pattern to plug Daytona, E2B, Modal, Cloudflare Containers, etc. behind one abstraction.

```ts
interface SandboxClient<TState> {
  readonly backendId: string;
  readonly capabilities: SandboxCapabilities;

  /** Verify the backend is reachable + configured. Throws on misconfig. */
  healthCheck(): Promise<{ ok: true; runtime: string }>;

  /**
   * Boot-time reconciliation: kill any sessions tagged with a different
   * `cogmo.instance` than the current run. Runs once at startup; the
   * per-minute `reaper` keeps things tidy after that. No-op on managed
   * backends until they grow an orphan-reconcile pass of their own.
   */
  reconcileCrashedInstances(currentInstanceId: string): Promise<{ orphansReaped: number }>;

  /**
   * Ensure `image` is reachable from the backend (locally cached on
   * Local-Docker, registry-reachable on Daytona). Idempotent and cheap
   * when satisfied. Consumers call this before `create()` so the first
   * task doesn't pay an unbounded pull inside its own latency budget.
   */
  ensureImagePresent(image: string): Promise<void>;

  create(spec: SessionSpec): Promise<SandboxSession<TState>>;
  resume(state: TState): Promise<SandboxSession<TState>>;

  /**
   * Discover the live root session (depth-0 container created by the
   * orchestrator) for `taskId`, or null when none is currently alive.
   * Used in the orchestrator's get-or-create path after an idle TTL
   * where a prior session may or may not still exist.
   */
  tryResumeByTaskId(taskId: string): Promise<SandboxSession<TState> | null>;

  /** Tear down the session and its underlying sandbox (cascade). Idempotent. */
  delete(session: SandboxSession<TState>): Promise<void>;

  /**
   * Tear down every session whose state was created with the given
   * `taskId`, regardless of whether the orchestrator still holds a
   * handle. Used by failure cascades and the reaper. Idempotent.
   */
  deleteByTaskId(taskId: string): Promise<void>;

  serializeState(state: TState): Record<string, unknown>;
  deserializeState(payload: Record<string, unknown>): TState;

  /** Release backend-level resources (close docker connections, listeners). */
  shutdown(): Promise<void>;
}

interface SessionSpec {
  /** Logical task id — propagates to backend lineage tracking and labels. */
  taskId: string;
  /** Container image. The backend assumes `ensureImagePresent` has succeeded. */
  image: string;
  resourceLimits: ResourceLimits;
  /** When the session should be reaped if not torn down sooner. */
  expiresAt: Date;
  /**
   * Working-tree material to materialize at session start. Optional —
   * coding-delegation supplies it, skills container-tier omits it because skill
   * workers don't run in a checkout. Backend resolves the field per its
   * `workingTreeTransport` capability (bind-mount on Local-Docker,
   * git-clone on Daytona).
   */
  worktree?: WorktreeSpec;
  /**
   * Persistent per-task scratch (Local-Docker named volume mounted at the
   * image's home dir). Optional — coding-delegation uses it to persist
   * the Claude Code CLI's session state across exec calls; skills container-tier
   * omits it because the `recycle` isolation contract forbids state
   * surviving the task. Daytona ignores this field — managed sandboxes
   * have provider-owned persistence.
   */
  homeVolume?: HomeVolumeSpec;
  askpass?: AskpassMaterial;
  /** Process env for the container (`CLAUDE_CODE_OAUTH_TOKEN`, …). Never host `process.env`. */
  env?: Record<string, string>;
  /**
   * Whether the session gets a Docker API proxy socket (Proxy Design →
   * Which sessions get a socket). Required, so every caller states it.
   */
  dockerSocket: boolean;
  /**
   * Required, so every caller states it. `"none"`: Local-Docker creates the
   * container with `NetworkMode: none`, so its only interface is loopback;
   * with `dockerSocket`, it can still create a child on the default bridge
   * through the proxy socket. Daytona refuses `"none"`: a Tier 1 or 2 organisation's network
   * policy overrides a sandbox's `networkBlockAll`. `"bridge"` is the
   * backend's default network. `[proposed]` (skills S7) The create refuses an
   * `egressSocket` with `"bridge"`, and the skills session schema (a Zod
   * refinement) requires an `egressSocket` on every `"none"` session whose
   * `purpose` is not `reap` (skills.md → Egress proxy → One path).
   */
  network: "bridge" | "none";
  /**
   * `[proposed]` (skills S7) A per-session Unix socket the backend creates
   * before the container, whose acceptor pipes each connection to
   * `127.0.0.1:<targetPort>` in Cogmo's process, mounted read-only at
   * `containerPath` (skills.md → Egress proxy → Session socket).
   */
  egressSocket?: { targetPort: number; containerPath: string };
  /**
   * `[proposed]` (skills S14) `ReadonlyRootfs`, a tmpfs at each path,
   * `ShmSize` and `IpcMode: private` (skills.md → State reset between
   * tasks → Inter-task wipe). `execGroups` is the tmpfs at
   * `/run/cogmo-exec`, mode 0700, owned by the supervisor uid, where the
   * backend's exec wrappers record their process groups; it is required,
   * so no session with a read-only root starts without it.
   */
  readOnlyRoot?: {
    tmpfs: ReadonlyArray<{ path: string; sizeBytes: number; uid: number; mode: number }>;
    execGroups: { path: "/run/cogmo-exec"; sizeBytes: number; uid: number; mode: 0o700 };
    shmSizeBytes: number;
  };
  /**
   * `[proposed]` (skills S14) The skills venv cache volume, mounted at
   * `/skill-venvs`, in place of `depsCacheVolume`. Absent, no venv volume
   * is mounted. Only a populate session sets `readOnly: false`
   * (skills.md → Populate → Populate session).
   */
  dependencyCache?: { volume: string; readOnly: boolean };
}

interface SandboxSession {
  readonly state: SandboxSessionState;

  exec(cmd: readonly string[], opts?: ExecOptions): Promise<ExecResult>;
  execStreaming(cmd: readonly string[], opts?: ExecOptions): Promise<ExecStreamingHandle>;

  read(path: string): Promise<ReadableStream<Uint8Array>>;
  write(path: string, data: ReadableStream<Uint8Array> | Uint8Array, opts?: WriteOptions): Promise<void>;

  cleanup(): Promise<void>;
}

/**
 * Buffered exec result. `stdout` / `stderr` are read fully into memory —
 * intended for short, bounded commands. Backends cap buffered output at
 * `SANDBOX_EXEC_BUFFER_LIMIT` (default 1 MiB per stream); when a command
 * exceeds the cap, `truncated` is set and the stream contents are clipped
 * to the cap. Consumers expecting larger output use `execStreaming`.
 */
type ExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  wallTimeSeconds: number;
  truncated: boolean;
};

/**
 * Streaming exec handle. `stdout` / `stderr` are demultiplexed Node
 * `Readable`s, per-chunk rather than per-line. They end when the exec
 * settles, and fail with the transport's error only when it breaks while
 * output is flowing; `exited` reports the outcome either way.
 *
 * `exited` settles once and never rejects. `wait()` is its throwing form:
 * the transport's own error, or an `ExecError` whose `failure` is the
 * `timed_out`, `disposed` or `no_exit_code` value `exited` carries.
 *
 * `dispose()` tears the exec down. Local-Docker stops the command's process
 * group (TERM, then KILL) from a second exec and closes the attach socket;
 * the Daytona PTY kills its process; a Daytona session command has its
 * session deleted. Idempotent. Resolves once every teardown it caused has
 * finished or given up.
 */
interface ExecStreamingHandle {
  stdin?: Writable;
  stdout: Readable;
  stderr: Readable;
  readonly exited: Promise<Result<{ exitCode: number }, ExecFailure>>;
  wait(): Promise<{ exitCode: number }>;
  dispose(): Promise<void>;
}

type ExecFailure =
  | { kind: "timed_out"; deadline: "total" | "idle"; timeoutMs: number }
  | { kind: "disposed" } // dispose(), or ExecOptions.signal aborted
  | { kind: "transport_failed"; error: Error }
  | { kind: "no_exit_code"; reason: string };
```

### Wall-clock and idle timeouts `[confirmed]`

Streaming-exec callers pass two independent timeouts on `ExecOptions`:

| Field | Triggers when |
|-|-|
| `timeoutMs` | total wall-clock since `execStreaming()` was called, start included |
| `idleTimeoutMs` | no stdout/stderr chunk for `idleTimeoutMs` once the command runs; restarted once more when the output ends, to bound fetching the exit code |

Both default off (no cap). Either settles the exec as `timed_out` at once and tears it down after (see Exec lifecycle below); a deadline that fires once the exec has settled does nothing. `ExecOptions.signal` is the caller's own cancellation: aborting it disposes the exec.

Why two, not one. The Daytona wedge incident (4-day stuck task, run id `01KRM7A886F293XVTJPVB9CZ91`) was a transient WS hang on `getSessionCommandLogs`: the underlying WebSocket held open silently, the daemon never sent close, and `await handle.wait()` blocked forever. A single total-deadline cap would have caught it, but the cap that fits one workload (e.g. `git checkout` 60s) is wrong for another (`claude -p` streaming for tens of minutes). Splitting into total + idle lets `claude` opt into "stream as long as you want, but never go silent for >N minutes" while keeping `git` calls bounded by their natural wall-clock. This is the same shape e2b ships ([e2b-dev/E2B #1128](https://github.com/e2b-dev/E2B/issues/1128) — streaming calls only honored connect timeout, not read), Modal exposes ([`Sandbox.create(timeout=..., idle_timeout=...)`](https://modal.com/docs/guide/timeouts)), and WebSocket best practice recommends as the "75% rule" — ping at 0.75× the shortest proxy idle. Daytona's own [#2510](https://github.com/daytonaio/daytona/issues/2510) describes the stream-doesn't-close bug; [#2513](https://github.com/daytonaio/daytona/issues/2513) the missing async completion API. Both are upstream limitations the timeout pair routes around.

Per-callsite defaults are owned by the caller, not the backend — see [coding-delegation.md → Per-callsite exec timeouts](coding-delegation.md#per-callsite-exec-timeouts-confirmed). Backends never inject a default; passing nothing means no cap (skills container-tier, and any caller that genuinely wants an unbounded exec).

### Exec lifecycle `[confirmed]`

Every backend runs its execs through one lifecycle: a pure transition table (`src/sandbox/exec-state.ts`, effects as data) driven by `runExec` (`src/sandbox/exec-run.ts`). A backend is an `ExecBackend` adapter with three operations: `start` (launch the command, deliver its output and the end or failure of its output stream), `fetchExit` (the exit code, or why there is none) and `teardown` (release what `start` acquired).

```
awaiting_stdin ─stdin_ended─► starting ─started─► running ─stream_ended─► draining ─exit_code─► settled
any live state ─ deadline · dispose · start_failed · stream_failed ─► settled
```

`awaiting_stdin` exists only for a backend that needs the caller's whole stdin before it can start (the Daytona PTY). `draining` fetches the exit code, and the PTY's stderr tmpfile with it.

- **Settlement never waits on teardown.** A deadline, `dispose()` or an aborted `signal` settles `exited` at once; teardown is an effect of settling, bounded by its own timeout. A transport that cannot be torn down (a `deleteSession` that fails, a WebSocket that never closes) leaves a logged failure, not a hung caller.
- **What a teardown stops.** Local-Docker: the Engine API has no exec kill, and closing the attach socket leaves the process running, so each command runs under a `sh` wrapper that records its process group, and teardown signals the group (TERM, then KILL) from a second exec. Daytona PTY: `kill()`. Daytona session: `deleteSession`, which the SDK does not document as stopping the command's processes.
- **The exit code is fetched before teardown,** which can erase it (Daytona's `getSessionCommand` 404s once the session is deleted). Local-Docker re-inspects until the daemon has reaped the exec, since its attach stream can end while `ExitCode` is still null, and reports `no_exit_code` if it never is.
- **Deadlines bound the whole exec,** start included: an upload, `createPty` or `sendInput` that never returns settles as `timed_out`. A start still in flight sees the settlement on its `AbortSignal` and stops before its next remote step; whatever it acquires late is torn down again.
- **The first settling event wins.** Output after settlement is dropped and restarts nothing; only output while `running` restarts the idle deadline. What the transport reports while the start is in flight is delivered after the start's own outcome, so the order never depends on microtask timing.
- **A failed teardown is retried** by the next `dispose()`, or by one that arrived while it ran, and changes no outcome. `dispose()` resolves once the teardowns it caused, retries and a late start's included, have finished or given up.

### Discriminated options and state

`SandboxClientOptions` and `SandboxSessionState` are discriminated unions keyed on `type: "local-docker" | "daytona" | …`. State is JSON-serializable: a Daytona sandbox id or a Docker container id is memoized in the step result that created the session, so `resume(state)` can rejoin it from a later invocation. No column stores it. `resume()` is the crash-recovery contract.

### Capability flags

```ts
interface SandboxCapabilities {
  siblingContainers: "host-proxy" | "sandbox-internal" | "unsupported";
  hostBindMount: boolean;
  customImage: boolean;
  volumes: "docker" | "managed" | "none";
  workingTreeTransport: "bind-mount" | "git-remote";
  depsCacheSharing: "shared-volume" | "per-sandbox";
  noNetworkSessions: boolean;   // creates a session with `network: "none"`
}
```

Hard transport differences (how working-tree material moves into the sandbox) live behind capability flags so the orchestrator can branch on transport without backend awareness. Soft policy differences (e.g. whether the Cogmo proxy logs every child container create) just don't fire on backends that lack them.

### Per-backend capability matrix

| Capability | Local-Docker | Daytona |
|-|-|-|
| `siblingContainers` | `host-proxy` | `sandbox-internal` |
| `hostBindMount` | `true` | `false` |
| `customImage` | local pull | registry pull |
| `volumes` | `docker` | `managed` |
| `workingTreeTransport` | `bind-mount` | `git-remote` |
| `depsCacheSharing` | `shared-volume` | `per-sandbox` |
| `noNetworkSessions` | `true` (`NetworkMode: none`) | `false`: a Tier 1 or 2 organisation's policy overrides `networkBlockAll` |
| Userns isolation | rootless daemon | provider-owned |
| Cogmo cgroup parent | yes | n/a |
| Cogmo Docker proxy | yes | n/a |
| `ensureImagePresent` | dockerode inspect + pull | `snapshot.get` + `snapshot.create` to ensure a named snapshot is ACTIVE; `create()` then references the snapshot |
| Buffered exec | dockerode | `executeCommand` |
| Streaming exec | dockerode demux | session-logs WebSocket + `stdbuf` |
| `resume(state)` | container-id inspect | sandbox-id rehydrate |
| Worktree-less sessions | yes (skills container-tier) | yes (skills container-tier) |

The Daytona column goes with the backend, and the flags with it ([Daytona Removal → What stays](#what-stays-proposed)).

### Backend selection

Selected at deploy time via `SANDBOX_BACKEND` env var with values `local-docker` (default) or `daytona`. Switching backends is a config change; downstream code never references a backend by name. A single Cogmo deployment runs exactly one backend — selection is process-wide, not per-task. `daytona` is accepted until its removal ([Daytona Removal](#daytona-removal)).

## Local-Docker Backend

The local-Docker backend runs task containers as siblings on the host's Docker daemon, with a Cogmo-managed proxy injecting policy on every `POST /containers/create`. The supported daemon runs rootless, on cgroup v2 with the systemd cgroup driver, which rootless Docker needs to apply resource limits.

### Topology `[confirmed]`

Host daemon runs normally. Cogmo adds:

1. **Container supervisor** — creates task containers directly against the host daemon with the configured `HostConfig.Runtime` ([Runtime](#runtime-confirmed)).
2. **Docker API proxy** — per task container, Cogmo allocates a Unix socket at `${SANDBOX_PROXY_SOCKET_DIR}/<task-id>-<generation>.sock` (default `/var/lib/cogmo/sockets/`, image-provisioned and chowned to the runtime user), mounted into the task container at `/var/run/docker.sock`.
3. **Sibling-container spawn model** — when the task container (or its tooling) calls the proxy to create a child, the child is a *sibling* on the host daemon, not a truly nested container. The parent relationship lives in Docker labels, and in Cogmo's DB, where the proxy inserts each child's row (Proxy Design → Child containers). The proxy sets each child's `HostConfig.Runtime` to the task's, so every container in the tree runs under the same runtime.

Topology 2 — nested `dockerd` inside the task container — is deferred. Only added if a specific use case requires a private daemon (rare for personal scale).

### Runtime `[confirmed]`

The supported configuration runs task containers under `runc` on a rootless Docker daemon; `SANDBOX_RUNTIME=runc` turns the sandbox on. `sysbox`, and the per-task `allow_privileged_runc` override that forces `runc`, stay until sysbox's removal (todo.md).

The sandbox boot stage (`boot/sandbox.ts`) refuses the Local-Docker backend unless every daemon it runs containers on lists `name=rootless` among its `GET /info` `SecurityOptions`, and checks before inserting the instance row. `cogmo serve` reads the daemon task containers run on (`DOCKER_HOST`) and, over `SANDBOX_HOST_DOCKER_SOCKET` as the proxy reaches it, the daemon the proxy forwards children to, which can be another. A `cogmo skills` command, whose sessions mount no Docker socket, checks the first when it first builds its client. `SANDBOX_ALLOW_ROOTFUL_DAEMON=true` accepts a rootful daemon, with one warning naming each; `sysbox` needs a rootful daemon, so it needs the flag. `SecurityOptions: null`, Docker's empty list, reads as rootful. A boot read of `/info` that fails, gives no answer within `BOOT_PROBE_DEADLINE_MS` (60 s), or isn't a JSON object whose `SecurityOptions` are a list of strings or `null` is refused even under the flag, which accepts a daemon known to run as root, not one whose mode is unknown. The proxy parses its own `/info` read by the same rule, so it publishes no port on a daemon whose answer breaks it. Tests build `LocalDockerSandboxClient` directly or boot with the sandbox off, so CI's rootful Docker needs no flag.

The daemon's user namespace is the boundary. Root in a task container maps to the daemon's host user, so a container escape lands on that user rather than host root; a kernel exploit can still reach host root. That user owns the daemon, and through it the app container and its secrets. Every container on the daemon shares one uid mapping, so a task's uid 1000 is the app's host uid too while the app runs as its image's uid 1000. [Hardening](#hardening-proposed) narrows this.

#### Dev machine

Local `pnpm dev` leaves the Local-Docker sandbox off unless `SANDBOX_RUNTIME` is set. Sandbox code is developed against a rootless Docker daemon.

#### Alternatives

Tested 2026-12-02 with gVisor release-20260406 on a rootless Docker daemon; the timings and flag results are from that run.

| Option | Verdict | Why |
|-|-|-|
| Sysbox | Dropped | Needs a daemon running as root, and upstream fixes lag: the Ubuntu 25.04+ AppArmor break ([nestybox/sysbox#947](https://github.com/nestybox/sysbox/issues/947)) has had only a host-profile workaround since 2025-07. Its code paths await removal (todo.md). |
| gVisor (`runsc`) on the rootless daemon | Blocked upstream | runsc can't create cgroups through systemd under a rootless engine: `systemd error: Permission denied`, the same systemd path [google/gvisor#11543](https://github.com/google/gvisor/issues/11543) reports failing under rootless Podman. It starts only with `--ignore-cgroups`, which leaves memory and PID limits unenforced. It reaches the proxy socket only with `--host-uds=open`. Overhead measured on the systrap platform: 2–15× on file-heavy work (`git status`, a file walk), ~4× per process spawn, ~2.7× on a TypeScript typecheck, ~460 ms per sandbox start. Revisit when rootless runsc enforces cgroups. |
| gVisor on a daemon running as root | Rejected | Limits work, but a proxy bypass reaches host root instead of the daemon's user. |
| VM per task (Kata, Firecracker) | Not pursued | Needs KVM, a guest's memory per task, and a new transport for the proxy, since a host Unix socket doesn't cross into a guest. One VM per worker host ([Worker split](#worker-split-proposed)) is the cheaper shape. |

#### Hardening `[proposed]`

In order of cost:

1. **Create fields Docker and Podman both honour.** `[confirmed]` Every container the supervisor creates (a coding task, a skills worker or one-shot, the deps populate and reaper, a salvage container) runs with `SecurityOpt: ["no-new-privileges"]` and `CapDrop: ["ALL"]` (`supervisor.ts`). A proxied child's create gets `no-new-privileges` and the child set's capability fields (Create policy), and an exec the proxy forwards into the task's own container runs as the container's user (Exec policy); what that leaves a task unable to install is in [coding-delegation.md → Base Image](coding-delegation.md#base-image-proposed). The default seccomp profile stays, since it denies a container the new user namespace many kernel exploits start from. Under `sysbox-runc` the capability fields may not bind a root process (Proxy Design → Residuals). The Daytona backend sets neither field.
2. **A uid range per container.** Rootless Podman with `userns = "auto"` gives each container its own slice of the user's subordinate ids, so container root maps to an id that owns nothing, not to the engine's user. Bind mounts would take `:idmap` to keep the worktree's ownership. A spike decides whether Podman becomes the supported engine: Cogmo targets one. The fallback is a second rootless Docker daemon, owned by another host user, for tasks only.
3. **[Worker split](#worker-split-proposed).**

### Worker split `[proposed]`

Core (agent loop, transport, database, secrets) runs apart from the workers that run untrusted code (coding tasks, the skills container tier, untrusted MCP servers), on another host or host user, so a worker escape reaches the worker's own credentials, not core's.

A worker dials in as a connector ([connectors.md → Coding on a connector](connectors.md#coding-on-a-connector-proposed)) and runs containers on its own daemon; core holds no Docker socket. A worker host can be another machine or one VM on the same machine: a VM boundary without a VM per task, since the proxy runs inside the VM with the worker. Across hosts it replaces [Deployment Topology](#deployment-topology-proposed)'s split-hosts transport: the whole local backend (supervisor, proxy, daemon) moves to the worker. Needs its own design: what crosses the wire (credentials, the worktree, skill `ctx` calls) and how the skills pool and the MCP runner become worker jobs.

### Data Model `[confirmed]`

Owned by `src/sandbox/store/`.

```sql
-- Enumerated types (Drizzle pgEnum in the store schema)
CREATE TYPE container_runtime AS ENUM ('sysbox-runc', 'runc');
CREATE TYPE container_status  AS ENUM ('starting', 'running', 'exited', 'reaped');
CREATE TYPE container_reaped_reason AS ENUM ('ttl_expired', 'cascade', 'dead_instance', 'crash_reconcile', 'start_failed', 'unknown');

containers (
  id               UUID v7 PK,
  docker_id        TEXT NOT NULL UNIQUE,            -- Docker's container ID
  parent_id        UUID REFERENCES containers(id),  -- null = created by Cogmo directly
  root_task_id     UUID NOT NULL,                   -- denormalized, NO FK — not every container belongs to a coding task
  depth            INT NOT NULL,                    -- 0 = task container, 1+ = spawned by tooling
  image            TEXT NOT NULL,
  runtime          container_runtime NOT NULL,
  labels           JSONB NOT NULL,                  -- ContainerLabelsSchema = z.record(z.string(), z.string())
  resource_limits  JSONB NOT NULL,                  -- ResourceLimitsSchema = z.object({ cpus, memory_bytes, pids }); cpus at most 1,000,000
  status           container_status NOT NULL,
  reaped_reason    container_reaped_reason,         -- why the row is `reaped`; CHECK chk_containers_reaped_reason: (status = 'reaped') = (reaped_reason IS NOT NULL)
  ttl_expires_at   TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  exited_at        TIMESTAMPTZ,
  instance_id      UUID NOT NULL                    -- references cogmo_instances.id
)
```

No exit code: Cogmo never observes one. A reap removes the container before anything inspects it, and a container the stale pass finds missing from the daemon took its exit code with it.

`networks` and `volumes` have the same lineage columns and a `created | reaped` status. They hold the objects the proxy creates for a task (Proxy Design → Authorization boundary): `[confirmed]` the proxy inserts a `networks` row for each network a task creates, and a `volumes` row for each volume. `[confirmed]` Both tables carry `reaped_reason sandbox_object_reaped_reason`, tied to the status by a CHECK, and `volumes.docker_id` is unique among `created` rows only, through a partial unique index (Network and volume state machine).

`parent_id` + `root_task_id` + `depth` computed at insert time from the parent row. No recursive CTE in the hot path.

```sql
cogmo_instances (
  id         UUID v7 PK,
  host       TEXT NOT NULL,
  pid        INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stopped_at TIMESTAMPTZ,                          -- null = open instance; set on graceful shutdown, or by the next boot's reconcile
  serve_instance_id UUID NOT NULL REFERENCES serve_instances(id)  -- [proposed] the Cogmo process (a serve, or a CLI running this stage) this sandbox instance belongs to
)
```

Row inserted in bootstrap before any sandbox operations; `stopped_at` set on graceful shutdown, or by the next boot's `reconcileCrashedInstances` once it has reaped the instance's containers (a crash leaves it NULL). A `cogmo skills` command inserts its own row when `bootstrapCliSandbox` first builds its client, runs no reconcile, and closes the row when it exits; a serve booting while it runs, or after it crashed, closes the row and reaps its containers, as for any other open instance ([skills.md → Register-time CPython checks](skills.md#register-time-cpython-checks-confirmed-except-where-marked)). Orphan detection joins `containers.instance_id → cogmo_instances.id` — any container tied to a row with non-null `stopped_at`, or a row that was never closed and whose pid no longer exists on the host, is an orphan.

`[proposed]` `serve_instance_id` ties the row to its process's `serve_instances` row, owned by `serve/store/` and defined in [skills.md → Data model](skills.md#data-model-confirmed), whose database-generated id every per-process record keys on. The core boot stage inserts that row for every `cogmo serve`, and `bootstrapCliSandbox` just before its `cogmo_instances` row, when a `cogmo skills` command first builds its client, so the sandbox stage mints no second process id. Each existing `cogmo_instances` row was itself one Cogmo process that ran this stage, a serve or a CLI, so its migration inserts one `serve_instances` row per existing `cogmo_instances` row, its `created_at` the instance's `created_at`, and points each instance at its own row; the column is NOT NULL from the start, and the history keeps one row per process.

The Daytona backend does not use these tables — its state lives in `SandboxSessionState` (provider sandbox id) and Daytona's own infrastructure.

### Label Schema `[confirmed]`

Every container Cogmo creates or proxies gets these Docker labels:

| Label | Value | Purpose |
|-|-|-|
| `cogmo.managed` | `"true"` | Identifies Cogmo-owned containers for orphan detection |
| `cogmo.instance` | `<run_id>` | Current Cogmo process's run id — on restart, anything with a different instance is an orphan |
| `cogmo.root_task` | `<task_id>` | Cascade scope — everything with the same value is reaped together when the task ends |
| `cogmo.parent` | `<docker_id>` | Parent container's Docker id (empty for root) |
| `cogmo.depth` | `<int>` | Depth in the tree |

Labels are the **mirror**; Cogmo DB is **authoritative**. Labels enable orphan detection via `docker ps --filter label=cogmo.managed=true` and survive Cogmo restarts for reconciliation.

### Proxy Design

The proxy lives in `src/sandbox/proxy/` and runs inside `cogmo serve` `[confirmed]`. Each task gets one Unix socket, `${SANDBOX_PROXY_SOCKET_DIR}/<task-id>-<generation>.sock` (`task-sockets.ts`), bind-mounted at `/var/run/docker.sock` into that task's depth-0 container and nowhere else. The socket a connection arrives on is the caller's identity, so there are no tokens. A shared `http.Server` parses every request. `router.ts` classifies it against the route table, `plan.ts` runs the checks its route class needs (`ownership.ts`, `network-ownership.ts`, `volume-ownership.ts`, `network-endpoint.ts`, and `create-policy.ts`, `exec-policy.ts`, `network-create-policy.ts` and `volume-create-policy.ts`, which rebuild a container, exec, network or volume create body), and `forward.ts` sends what passed, an upgrade through `upgrade.ts` and `upgrade-forward.ts`. The checks are pure: they read the daemon only through injected `DaemonLookups` and `RefLookups`, which the HTTP edge implements (`daemon-lookups.ts`), and the store only through `ContainerRows`, which the boot stage builds with `storeContainerRows` (`src/sandbox/store-container-rows.ts`), `TaskNetworks`, built with `storeTaskNetworks` (`src/sandbox/store-task-networks.ts`), and `TaskVolumes`, built with `storeTaskVolumes` (`src/sandbox/store-task-volumes.ts`), a store failure there a `store_failed` value. The writes that follow a child's create, start and removal go through `ChildContainers` alone (Child containers).

#### Enforced today `[confirmed]`

- The image routes of the route table are forwarded under their canonical path without their own checks (slice 5): no registry-host rule on pulls or `/distribution` lookups. `POST /images/create` is a pull only: an import is denied, and a create's body is dropped.
- Only a session created with `dockerSocket: true` gets a socket: a coding task's (Which sessions get a socket, below).

This is not yet an authorization boundary:

- A task can pull from or look up any registry host (pulls or `/distribution` lookups).

The spec below replaces this.

#### Authorization boundary

Slices 1 to 4 are built: the create and exec policies, the create query policy and the `ProxyRejection` union, then container and exec ownership, the route table, the forwarded request with its version floor and hop-by-hop strip, and the container list and event filters, then child rows with their cap, the teardown order and `v=true` on every container removal, then upgraded streams, are `[confirmed]`, and so are slice 5c's network routes, slice 5d's volume routes and slice 5e's owned networks and volumes in the create policy. Every part not marked `[confirmed]` below is `[proposed]`.

**Ownership.** `[confirmed]` A task owns its scope's own depth-0 row, the `containers` row `TaskScope.anchor` names, while that row is not `reaped`, plus that row's children, the rows whose `parent_id` is its id (Child containers, below). The task's `root_task_id` alone does not decide it, because Cogmo's other depth-0 containers for the task carry it too: coding teardown's salvage containers, one of which mounts the PAT through askpass. Owned by task id, they would be the task's for as long as its socket outlived them, and only the order of teardown's steps would keep that from happening; anchored to the scope's own row, no order can. Ownership comes from the store on every request: `ContainerRows` returns the task's rows that are not `reaped`, and `ownership.ts` picks the owned ones from them. Labels are only the mirror (Label Schema). A request that checks ownership while the scope has no anchor yet (`null` until the supervisor has inserted the row), or its row is missing or `reaped`, is `unavailable`, before any daemon lookup. `[confirmed]` A task owns a `networks` row whose `root_task_id` is the scope's task id, whose `instance_id` is this process's instance and whose status is `created` (`network-ownership.ts`). Only the proxy inserts these rows, so none belongs to a salvage container, and the anchor that keeps those out of a container's ownership is not needed; `parent_id` records lineage only (the task's depth-0 row at insert). A network id is never reused, so the row alone decides. A network ref in a path that the task does not own and that is not `bridge` is `not_found` in the daemon's wording, as a container ref is. A network create needs the anchor, whose row is the new row's parent, and is `unavailable` before it exists. `[confirmed]` A task owns a volume on the same terms, and only when, besides its row, the volume's inspected `cogmo.root_task` and `cogmo.instance` labels match the row's, since a volume name can be reused (`volume-ownership.ts`); a volume create needs the anchor too. A volume name in a path that the task does not own is `not_found` likewise, and one it has no row of is answered so with no inspect. `[confirmed]` A network or volume ref in a container create's body that the task does not own is `not_found` likewise.

`[confirmed]` A container ref in a path or body (a full id, a unique id prefix or a name) is resolved through the daemon (`GET /containers/{ref}/json`), checked against the owned rows, and rewritten to the full id, so a rename between the check and the forward cannot redirect the request. A ref from a body has not been canonicalised as a path is: one leading `/` is dropped, the form `docker inspect` prints a name in (`.Name`), and a ref with an empty, `.` or `..` segment after that, which would move the inspect to another path, is `not_found` before any lookup. A ref the task does not own, whether a sibling's container, one of Cogmo's own or a missing one, gets the daemon's 404 wording. So does an id prefix that matches more than one container, which the daemon answers 400 (`multiple IDs found with provided prefix`). The default `bridge` network is identified by its resolved id (`GET /networks/{ref}`, compared with `GET /networks/bridge`), not its name, because the testcontainers port forwarder passes the id. `[confirmed]` Network refs resolve the same way (`GET /networks/{ref}`), and are checked against the owned rows by the resolved id; `bridge` is looked up only for a ref the task does not own. An inspect the daemon answers 404 for a ref equal to the exact `docker_id` of one of the task's `created` network rows moves that row to `reaped` (`gone`), and the request is answered with the daemon's 404, not forwarded, as for a container's full id (Container state machine); a 404 for a network name or an id prefix moves nothing. `[confirmed]` A volume is inspected by name (`GET /volumes/{name}`, bounded by 5 seconds), which also gives the labels Ownership checks, and an inspect 404 for a volume name equal to a `created` row's `docker_id` moves that row to `gone` the same way; a volume name with no `created` row moves nothing.

`[confirmed]` Exec ids are kept in memory per task socket: the proxy records the `Id` from each 201 to a `POST /containers/{id}/exec` sent through it, and `/exec/{id}/start`, `/resize` and `/json` accept only those, matched exactly as the daemon matches them, answering any other id the daemon's `No such exec instance: <id>`. A task therefore cannot start or resize an exec that Cogmo created on its depth-0 container, even though inspect lists those ids. A socket keeps at most 4096 ids, forgetting the oldest first (`exec-ids.ts`). A process restart loses the set, which is harmless because the containers go with it (Crash Recovery).

**Caps and cost.** `[confirmed]` A task holds at most 16 live children (`create-cap.ts`, the admission shared with the network cap): its rows at depth ≥ 1 in `starting` or `running`, under any of its depth-0 rows, plus the creates admitted on any of its sockets, a retiring one's included, an admission counting until its child's row is among the rows read. A create that finds the count at 16 first inspects those children: one the daemon answers 404 for is gone (a `docker run --rm` child removes itself, with no `DELETE` through the proxy) and moves to `exited` with the stale pass's transition. Each inspect is bounded by 5 seconds and by the socket's signal, since the reconcile runs before the create's deadline starts; one that fails otherwise, times out or is cut off counts the child as live. A child that exited but was not removed still counts (Residuals): marked `exited`, a restart of it would run under an `exited` row, which neither the TTL pass nor the cap counts. Once the socket's teardown has begun, a create at the cap is `unavailable`, full or not. The count and the admission are one synchronous step, so creates on one socket are admitted one at a time; only a create whose store read began before another's insert committed and whose decision came after that create settled can land past the cap, one past per such race, benign at single-user scale (store-pattern.md → admission caps). A container create mounts at most 16 distinct volumes, whose lock waits and inspects it makes while admitted, so each admission's work is bounded by that count, by 30 seconds for those checks and by its 60-second deadline once sent (Child containers). `[confirmed]` A task holds at most 8 networks: its `created` network rows for this task and this instance, read before the forward, plus its network creates admitted on any of its sockets. Network creates are admitted as container creates are (`in-flight-creates.ts`, a tracker per kind on each socket), under the same 60-second deadline, counted against their own cap, an admission counting until its row is among the rows read, and teardown's step 3 waits for them too; the residual race is the container cap's, one past per race. A create that finds the count at 8 first lists the counted networks by their ids, bounded by 5 seconds and by the socket's signal: a row with no listed network of its exact id moves to `gone` (`reconcile-task-networks.ts`). That clears a row whose insert committed after its create was cut off, over a network the cut-off removed, and one whose `DELETE` 204 left it `created` because its write failed; a listing that fails, times out, is cut off or is not a list of networks with full ids counts every row. A create past the cap after that is `denied`. A create cut off after its request reached the daemon releases its admission while the daemon may still create the network, which stays rowless until the orphan pass's grace window has passed, so the task can briefly hold one more than 8 per such create. `[confirmed]` A task holds at most 8 volumes on the same terms, with no label check on the rows counted, and with no at-cap reconcile: a stale row frees its place once an inspect or `DELETE` of its name moves it to `gone`, or the TTL pass or the cascade reaps it. A volume create whose `Name` equals one of those rows' `docker_id`, decided under the volume name's lock (Network and volume state machine), is exempt, since the daemon answers it with the existing volume and compose re-runs `up` that way: it is admitted, so teardown waits for it, and counts zero. A create with no `Name`, which the daemon names fresh, counts and takes no lock. A named create's admission carries its name from the moment it is admitted, so a container create's row check sees the volume being created (Create policy). A volume create cut off after its 201 keeps its admission until its row insert settles and, for an unnamed create, its volume's discard, so its late row cannot land past the cap.

`[confirmed]` Costs. A container route, an exec create included, costs one store read and one daemon lookup; an exec start, resize or inspect costs neither, since the in-memory set decides it; a network connect or disconnect costs two store reads (the network rows and the container rows) and up to three lookups (the network, `bridge` for a network the task does not own, and the container). A container list or event stream costs one store read. A container create costs two store reads, one before its policy's daemon lookups and one after them for the cap, one image inspect and, on a 201, one insert; at the cap, an inspect per live child and a write per child gone; and one `GET /networks/bridge` when it publishes a port on a rootful daemon, since a daemon restart with another `bip` moves the gateway. A child `start`, `restart` or `DELETE` the daemon accepts costs one store write, two for a `DELETE` whose read status a start moved, and a kill and a remove for a start whose row a reap finished. The daemon's `GET /version` is read the first time a create names a `platform`, and its `GET /info` the first time one publishes a port, both kept for the life of the process: the host's Os/Arch cannot change under it, and the daemon behind a socket path keeps its rootless mode. Concurrent creates share one read. A failed read is not kept, so the next create reads again. `[confirmed]` A network inspect or `DELETE` costs one store read and one daemon lookup, the inspect that resolves the ref, bounded by 5 seconds and by the socket's signal and `unavailable` past them, plus the `bridge` lookup for a ref the task does not own; an inspect also reads the container rows its `Containers` cut needs. An inspect 404 for a row's exact `docker_id` adds one write, and so does a `DELETE` the daemon answers 204 or 404. A network `DELETE` whose reply, status line and body, the daemon has not finished within 30 seconds, as a reaper's daemon call is bounded, is aborted and answered `daemon_failed`; its row follows the status if one arrived, and nothing is written if none did. A network list costs two store reads, the network rows and the container rows. A network create costs two store reads, the container rows for the task's live row and the network rows for its cap, and on a 201 one insert, and a network whose insert fails a listing by its id and one remove; at the cap, one listing and a write per row gone. `[confirmed]` A volume inspect or `DELETE` costs one store read and the inspect that resolves the name and reads its labels, which also answers an inspect, with the same writes; a name with no row costs no inspect. A volume list costs one store read; a volume create two, the container rows for the task's live row and the volume rows for its cap, and on a 201 one insert, superseding at most one row in the same transaction. `[confirmed]` A container create that names a network other than `default`, `bridge` and `none` adds one read of the network rows and a resolve per network ref, and one that mounts volumes two reads of the volume rows, one before its cap and one under its sources' locks, and an inspect per distinct volume. In the reaper, `reapNetwork` costs a remove and a write per row, and `reapVolume` a row re-read, an inspect, a remove and a write. Volume requests, container creates naming volume sources and reaper paths may wait for a name's lock (Volume name lock).

**The forwarded request.** `[confirmed]` The proxy never forwards `req.url`. It forwards the canonical path it classified, with container refs rewritten to full ids, and on a network connect or disconnect the `bridge` ref too, plus the query, parsed and re-serialised (`request-path.ts`). The path is percent-decoded once and cleaned at least as strictly as the daemon's router (gorilla/mux) cleans it: empty and `.` segments dropped, so a trailing slash goes too (`GET /_ping/` goes upstream as `/_ping`), `..` resolved, and `\` read as a separator. It is then re-encoded segment by segment, so the daemon routes the path the proxy checked. A target outside printable ASCII or with a fragment is `malformed`, and so is a path escape that does not decode to UTF-8 (`/images/%FF/json`) or a query escape that is not two hex digits (`?probe=%zz`), which `URLSearchParams` would otherwise forward as literal text.

- A version prefix below `v1.44` is `denied` on every route, compared as the daemon's `versions.compare` does. A version component outside JavaScript's safe integer range reads as 0, so `v1.99999999999999999999` is `v1.0` and denied. A request with no prefix goes to the daemon without one and gets the daemon's own version, so Cogmo requires a daemon of API 1.44 or later (Docker 25).
- `[confirmed]` `POST /containers/create` forwards the query keys `name` and `platform`, each only when non-empty, and drops every other key. docker-modem copies every option into the query string as well as the body, so `Image=…&HostConfig=…` arrive as query keys; the daemon reads no create query key but those two. The path is the canonical `/containers/create` under the request's version prefix.
- `[confirmed]` `POST /images/create` needs a non-empty `fromImage`, forwards `tag` and `platform`, each only when non-empty, denies `fromSrc`, `repo`, `message` and `changes`, and drops any other key (`image-create-query.ts`). The pull is forwarded with no body, and the client's, if it sent one, is drained: the daemon reads this route's parameters with Go's `ParseForm`, where a form body's values override the query's, so `?fromImage=alpine` with the body `fromImage=&fromSrc=…&repo=…` would import. docker-modem sends a POST's options as the query and again as a JSON body, so a dockerode or testcontainers pull has a body (`src/test/testcontainers-requests.ts`), and dropping it leaves the daemon the checked query alone. An import (`fromSrc`) would write any tarball under any name, so a task could replace the image the next coding task or a salvage container runs.
- Other routes forward their parsed query. List `filters` pass through, because the responses are filtered anyway. `[confirmed]` A child `DELETE` always carries `v=true`, in place of any `v` the task sent, and one whose `link` is true, read as the daemon reads it, is `denied` (Lifecycle row).
- What reaches the daemon is the re-serialised value the checks ran on, never the client's bytes: create, exec create, and network connect and disconnect bodies, where an integer outside JavaScript's safe range (above 2^53) is `malformed` rather than forwarded rounded. Each goes with `Content-Type: application/json`, whatever the client sent, so no route's parameters can be read from a form body.
- A normal forward drops the hop-by-hop headers `Connection`, `Proxy-Connection`, `Upgrade`, `Keep-Alive`, `TE`, `Trailer` and `Transfer-Encoding`, and every header the `Connection` value names (RFC 9110 §7.6.1) but the framing headers `Content-Length`, `Transfer-Encoding` and `Host`, from the request and from the daemon's response, and Node re-frames both bodies. A chunked request body stays chunked: Node frames a piped body by its `Content-Length` otherwise, and would send a `GET` or `DELETE` body unframed, for the daemon to read as the next request. Relayed, the daemon's `Connection: keep-alive` would hold open a client connection that asked to close, and a forwarded `Trailer` on a body-less request would make Node's client throw.

**Outcomes other than a forward** form a sealed union, `ProxyRejection` (`proxy/rejection.ts`), which the HTTP edge maps to a status once. `[confirmed]`:

| Kind | Status | When |
|-|-|-|
| `not_found` | 404, in the daemon's wording for the object type (`No such container: <ref>`, `No such exec instance: <id>`, `network <ref> not found`, `get <name>: no such volume`) | The ref is unknown, unowned, `reaped` or an ambiguous id prefix, an exec id was not created through this socket, or a create names an image the daemon does not have (`No such image`). A ref to a sibling's or Cogmo's object gets the same answer as a missing one. Names still leak existence elsewhere (Residuals) |
| `denied` | 403, naming the route, query key or field | The route class, a query key, a body field or a cap is not allowed, or an upgrade is: on a route that is not a stream route, or to a protocol other than its route's. Or a volume 201 lacks this task's `cogmo.root_task` (`foreign`, Network and volume state machine) |
| `malformed` | 400 | The request target is outside printable ASCII, has a fragment or a malformed percent-encoding. The body is not a JSON object, ends before its `Content-Length`, or fails its schema, a key holds a non-ASCII character or is `__proto__`, `constructor` or `prototype`, two keys differ only in case, or the daemon answers the image inspect 400 for a reference it cannot parse. So is an upgrade whose body is chunked. An upgrade pipelined behind a request whose answer is still being sent is logged `malformed`, and its connection closed with nothing written. A body that is not JSON is named by the position of the failure at most, never by its text, which can hold a secret (an `Env` token), in the answer and in the log |
| `too_large` | 413 | A body the proxy buffers (a rewritten body or an upgrade's) is over 1 MiB |
| `headers_too_large` | 431 | The request's headers reach the server's count of 100, or pass Node's 16 KiB. Node's parser fails a request past either limit before there is a request to classify, and the proxy logs it as a refused request and answers it, or, while an earlier request on the connection is still being answered, closes the connection, since a 431 would overtake that answer; the proxy refuses one with exactly 100 itself, so whichever side enforces the count, a forward never frames its body by a header view Node cut short |
| `expectation_failed` | 417 | An upgrade carries `Expect`: Node never sends `100 Continue` for an upgrade, and the proxy reads the body before it dials the daemon, so the client and the proxy would wait on each other |
| `unavailable` | 503 | The store read or the daemon resolve failed, a daemon lookup the create policy needs (image inspect, `GET /version`, `GET /info`, the `bridge` gateway) failed, the daemon has no `bridge` network, the scope has no live depth-0 row, the daemon's container list is not a JSON list, or its network list or network inspect reply is not a JSON list or network. Or a network create's row read, or its at-cap reconcile, failed. Or the scope is gone because the task is being torn down, for a request and for an upgrade alike. Or a network or volume create comes before the scope's anchor, or a volume create's row read failed. Or a volume 201 is labelled with this task but another instance (Network and volume state machine). Or the daemon's volume list or inspect reply is not a volume list or volume, or a volume inspect passed 5 seconds. Or a request waited 5 seconds for a volume name's lock. Or a volume request's client, or that of a container create that mounts volumes, went, or its task was torn down, while it waited for the lock or before it was sent. The client may retry |
| `daemon_failed` | 502 | The daemon connection failed before a response; for an upgrade, the dial failed, or the connection reset, closed or sent what is not HTTP before the daemon's response head was in, or the daemon answered `101` without `Connection: Upgrade`, and the 502 goes on the raw socket. Or a container list, exec create or upgrade refusal the proxy reads whole ended early or passed 16 MiB. Or a container, network or volume create's answer could not be read, or passed 1 MiB on a 201 or 16 MiB otherwise, or, on a 201, names no 64-character hex id or, for a volume, names no volume or one other than the name asked for (the daemon's name is logged, not answered), or the create, its row insert included, passed its 60-second deadline (one its socket's teardown cuts off has its connection closed, unanswered). Or a child `start`, `restart` or `DELETE` reply was cut short mid-body, after its status moved the row. Or a volume `DELETE` passed 30 seconds |
| `record_failed` | 500 | The daemon created a container or a network and inserting its row failed. The proxy answers at once and removes the object in the background, a container with its anonymous volumes; one the daemon would not remove is left to the orphan pass. The same for a named create's volume, which is not removed, since its 201 may name a volume the task already had; an unnamed create's volume is discarded (Proxy Design → Child containers) |

**Route table.** `[confirmed]`, except the parts slice 5 brings, marked in their rows. Paths are matched after the version prefix is stripped and the path canonicalised (`router.ts`). The first matching row wins, and a path no row matches is `denied`. Default-deny also covers routes the daemon adds later, and routes it has that no row lists: `GET /images/search`, `GET /images/{name}/attestations`, `PUT /volumes/{name}`, the checkpoint routes and `OPTIONS`. Each pattern mirrors the daemon's router (`daemon/server/router/*` at `docker-v29.9.3`), where `{name:.*}` and `{id:.*}` span segments, so `{id}` here does too: an exec id or image name may hold a `/`, and a legacy link names a container `/parent/alias`. Exec start and attach are stream routes, raw-piped only when upgraded; every other request goes through `http.request` as a normal request (Upgraded streams).

| Class | Routes | Outcome |
|-|-|-|
| Meta | `GET`/`HEAD /_ping`, `GET /version`, `GET /info` | forward |
| Create | `POST /containers/create` | create policy, forward, child row |
| Read | `GET /containers/{id}/json`, `/top`, `/logs`, `/stats`, `/changes`, `/export`; `GET`/`HEAD /containers/{id}/archive`; `POST /containers/{id}/wait`, `/resize` | owned, any depth |
| Write | `PUT /containers/{id}/archive` | Owned, depth ≥ 1 only. The depth-0 container's `/workspace` is a host bind, and the daemon extracts as container root with the tar's modes, so a write there could plant setuid files owned by container root in the host worktree: the daemon's user on a rootless daemon, host root on a rootful one without `userns-remap`. testcontainers copies only into children |
| Lifecycle | `POST /containers/{id}/start`, `/stop`, `/restart`, `/kill`, `/pause`, `/unpause`, `/rename`; `DELETE /containers/{id}` | Owned, depth ≥ 1 only. The depth-0 container's lifecycle belongs to Cogmo (`denied`). A `start` with no body, `null` or `{}` (the Ruby docker-api client, dockerode with options) is forwarded with no body; any other body, whitespace alone included, is `denied`: a body is the pre-1.24 `HostConfig`, which the daemon refuses past seven bytes. A `restart` is forwarded with no body, whatever it carried, since the daemon reads only its query. A `start`, `restart`, `stop` or `kill` forwards only the query keys the daemon documents for it (Lifecycle query keys, below); `pause`, `unpause`, `rename` and `DELETE` keep their query. A `DELETE` whose `link` is true, read as moby's `httputils.BoolValue` reads the key's first value (trimmed, lower-cased; empty, `0`, `no`, `false` and `none` are false), is `denied`, since the daemon then removes a legacy link and leaves the container; docker-py's `link=False` is forwarded. A `DELETE` goes with `v=true`. A `start` answered 204 or 304, a `restart` answered 204 and a `DELETE` answered 204, or 404 for a child already gone, move the child's row (Child containers) |
| Exec | `POST /containers/{id}/exec` (exec policy; `{id}` spans segments, as the daemon's `{name:.*}` route does, since a legacy link names a container `/parent/alias`); `POST /exec/{id}/start`, `/resize`; `GET /exec/{id}/json` | Create needs an owned container, at any depth, and any `User` it names on the depth-0 one is empty or `null` (Exec policy). The other three routes need an exec created through this task's socket |
| Attach | `POST /containers/{id}/attach`, `GET /containers/{id}/attach/ws` | owned, any depth |
| Lists | `GET /containers/json`, `/networks`, `/volumes` | Forwarded. The response keeps only owned objects, re-serialised: for containers, the scope's own row and its children (Ownership); for networks, the owned networks and `bridge` when the daemon returned it for the request's filters, known by its name, which the daemon refuses to create a network under; for volumes, those the task has a row of whose labels match it, as Ownership checks. A reply that is not a list of that type is `unavailable` |
| Events | `GET /events` | Forwarded once the scope's own row is found, as for an ownership check. Each NDJSON line is dropped unless it is an event of the task's own container (`Actor.ID`) or of one of its children (`Actor.Attributes["cogmo.parent"]`): the daemon copies a container's labels into its events, and the create policy overwrites any `cogmo.*` label a task sends. The task's `cogmo.root_task` is not enough, since its salvage containers carry it too. Network and volume events carry neither, so they are dropped. A line over 4 MiB, counted in bytes, is dropped up to its newline |
| Images | `GET /images/json`, `/images/{name}/json`, `/images/{name}/history`, `/distribution/{name}/json`; `POST /images/create` | Forwarded. `[confirmed]` `POST /images/create` under the query policy above. Images are shared across tasks and hold no task state. `[confirmed]` A pull or distribution lookup whose registry host is `localhost`, a `*.localhost` name, a stock loopback alias (`localhost.localdomain` and names under it, `localhost4`, `localhost6`, `localhost4.localdomain4`, `localhost6.localdomain6`, `ip6-localhost`, `ip6-loopback`) or an IP literal is `denied`, as is a host over 255 characters (port aside), or 261 with its port, because otherwise the daemon would fetch from the host's loopback, which it trusts as an insecure registry by default, or from a literal LAN address. IP literals are recognised in every numeric IPv4 form `inet_aton` accepts that a Docker reference can carry (`127.1`, `2130706433:5000`, `0x7f.1`), and as bracketed IPv6 (`registry-host.ts`). A name that resolves to loopback or the LAN through DNS is not covered (Residuals). |
| Networks | `POST /networks/create` (network policy); `GET`/`DELETE /networks/{id}`; `POST /networks/{id}/connect`, `/disconnect` | `[confirmed]` The network must be owned, or be `bridge`, identified by its resolved id, where every task may use `GET`, connect and disconnect: testcontainers reads the gateway there, and attaches containers to its port forwarder. Connect and disconnect take an owned network as they take `bridge`, both rewritten to the network's full id: the body's `Container` ref is resolved and rewritten to its full id, and must be owned, at any depth. A connect body may set `EndpointConfig.Aliases` only, and a disconnect body may set `Force`. `DELETE` on `bridge` is `denied`. An owned network's `GET` and `DELETE`, by name or by id, go upstream under its full id; a `DELETE` answered 204 moves its row to `reaped` (`removed_by_task`), and one answered 404 (`gone`); the daemon's 403 for a network with active endpoints is relayed and writes nothing. Every network object returned, by inspect or list, has its `Containers` map cut to owned containers |
| Volumes | `POST /volumes/create` (volume policy); `GET`/`DELETE /volumes/{name}` | `[confirmed]` Owned. An inspect is answered with the ownership check's own inspect, not forwarded again. A `DELETE`, bounded by 30 seconds, answered 204 moves the row to `reaped` (`removed_by_task`), and one answered 404 (`gone`); the daemon's 409 for a volume in use is relayed and writes nothing. A `DELETE` keeps its `force` (compose sends `?force=1`), which can turn a volume gone since the inspect into a 204, recorded as `removed_by_task` rather than `gone`, which nothing branches on. A named create, an inspect or a `DELETE` holds the volume name's lock, waiting at most 5 seconds for it (Network and volume state machine) |
| Denied | `/swarm`, `/nodes`, `/services`, `/tasks`, `/secrets`, `/configs`, `/plugins`, `/build`, `/session`, `/grpc`, `/auth`, `/commit`, `/system/df`; every `/{containers,images,networks,volumes,build}/prune`; `POST /containers/{id}/update`; `DELETE /images/{name}`; `/images/{name}/tag`, `/images/{name}/push`, `/images/{name}/get`; `/images/load`, `/images/get` | `denied` |

**Lifecycle query keys.** `[confirmed]` A child's `start` forwards only `detachKeys`, a `restart` and a `stop` only `t` and `signal`, and a `kill` only `signal` (`router.ts`, `child-plan.ts`). The rest are dropped, a start's undocumented `checkpoint` and `checkpoint-dir` among them, which would restore the child from a checkpoint under a host path.

**Create policy.** `[confirmed]`. The proxy builds a new body rather than patching the one it received (`create-policy.ts`, with the allowlist as Zod schemas in `body-schemas.ts`):

1. The body is parsed, and every object the proxy reads struct fields from is checked against the key rules under `malformed`. A zero-valued object outside the allowlist is dropped whole, unread, so it never reaches the daemon. Data-keyed maps are exempt, since their keys are data, except that a `__proto__` key is `malformed` there too: no plain object can hold it as data. The daemon decodes with Go's `encoding/json`, which matches field names case-insensitively, Unicode folding included (`ſ` matches `s`). Rejecting non-ASCII keys and keys that differ only in case leaves no key that could reach a field the proxy did not read.
2. Every struct field is read by its case-folded name and parsed through its own Zod schema. A number must be a JSON number, so `Memory: "1e12"` is `malformed`.
3. A struct field that is not on the allowlist is dropped if its value is zero, and `denied`, by name, otherwise. Zero means `null`, `false`, `0`, `""`, an empty list, or a struct whose fields are all zero. The exceptions are `MaskedPaths` and `ReadonlyPaths`: there the daemon reads `[]` as "clear the runtime's defaults", which unmasks every masked path and makes every read-only one writable (`--security-opt systempaths=unconfined`), so an empty one is `denied`. The Docker CLI sends every `HostConfig` field, mostly as zeros, and `Devices` and the five `Blkio*` device lists as `[]`. Unknown fields count too, so a field from a newer API version stays closed until it is listed. That covers the legacy fields the daemon reads from a second decode of the body below API 1.52 (`MacAddress`, `HostConfig.Capabilities`): the rebuilt body never carries them.
4. An allowlisted field is kept exactly as sent, zero or not. Data-keyed maps keep every entry, empty values included: `ExposedPorts: {"5432/tcp": {}}`, `Volumes: {"/data": {}}`, `Tmpfs: {"/tmp": ""}`, and labels with empty values. An empty `Entrypoint: [""]`, which clears the image's entrypoint, is kept as well. The map-valued fields are `Labels`, `ExposedPorts`, `Volumes`, `HostConfig.Tmpfs`, `HostConfig.PortBindings` and `NetworkingConfig.EndpointsConfig`.
5. The output is a fresh object with only canonical field names, plus the injected values.

| Field | Rule |
|-|-|
| `Image` | Required. A reference outside the reference grammar's characters, or with an empty, `.` or `..` path segment, is `malformed`, since it goes into the inspect's path. The proxy inspects it (`GET /images/{Image}/json`) and forwards the inspected `Id` in its place, so the image the checks ran on is the one the daemon runs, as refs are rewritten to ids elsewhere. An inspect 404 is answered directly as `not_found` (`No such image`), and the create is not forwarded. An empty `platform=` counts as absent. Any other `platform` is parsed and normalized as containerd's `platforms.Parse` and `Normalize` do it (lower-case; arch aliases such as `x86_64` → `amd64` and `aarch64` → `arm64`; arm64's `v8` and amd64's `v1` variants dropped; a lone OS or architecture completed from the daemon) and compared with the daemon's own, read from `GET /version` (`Os`/`Arch`). Anything else, including any other variant, an OS version (`linux(10.0)`) or a wildcard, is `denied`, so the inspect and the create see the same image. The child row's `image` records the name the task asked for |
| `name`, `platform` | Dropped from the body. dockerode sends its options both as the query and as the body, and the proxy takes these two from the query only |
| `Cmd`, `Entrypoint`, `WorkingDir`, `User`, `Hostname`, `Domainname`, `ExposedPorts`, `Healthcheck`, `StopSignal`, `StopTimeout`, `Shell`, `Tty`, `OpenStdin`, `StdinOnce`, `AttachStdin`, `AttachStdout`, `AttachStderr`, `NetworkDisabled`, `Volumes` (anonymous) | allowed |
| `Env` | Allowed, except an entry whose name starts with `SYSBOX_` (in any case), which is `denied`: sysbox reads per-container configuration from those. Image `ENV` merges into the same OCI env, so the create is also `denied` if the inspected image's `Config.Env` has a `SYSBOX_` key |
| `Labels` | Allowed. Keys that start with `cogmo.`, in any case, are dropped and the Cogmo labels injected |
| `HostConfig.Memory`, `PidsLimit` | `null` or `0` is absent and set from the task's `ResourceLimits`. A negative value is `denied`, since the API reads it as unlimited (`PidsLimit: -1`), and so is a value above the task's limit |
| CPU: `HostConfig.NanoCpus`, or `CpuQuota` with `CpuPeriod` | One quantity in either form. With neither form present (`null` or `0`), `NanoCpus` is injected from the task's limit, rounded down to whole nano-CPUs. The proxy refuses to register a task whose limits fail `ResourceLimitsSchema`, which caps `cpus` at 1,000,000, so every nano-CPU count is a safe integer. With both forms, the request is `denied`, because the daemon refuses the pair. A negative `CpuQuota` (unlimited) is `denied`, and so is a negative `NanoCpus` or `CpuPeriod`, a lone one included. CPUs are `NanoCpus / 1e9`, or `CpuQuota / CpuPeriod` with the daemon's default period of 100000 when `CpuPeriod` is absent, compared exactly with the limit's value, and above the task's limit they are `denied`. A `CpuPeriod` without `CpuQuota` is dropped |
| `HostConfig.MemoryReservation`, `MemorySwappiness`, `CpuShares`, `CpusetCpus`, `CpusetMems` | allowed |
| `HostConfig.ShmSize` | at most the effective `Memory` |
| `HostConfig.MemorySwap` | `null` or `0` (the CLI's default) is set to the effective `Memory`. Any other value must equal it, so `MemorySwap: -1` (unlimited swap) is `denied` |
| `HostConfig.OomScoreAdj` | ≥ 0 |
| `HostConfig.Ulimits` | `nofile` and `nproc` only |
| `HostConfig.CapAdd` | The child set (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `NET_BIND_SERVICE`, `SETGID`, `SETUID`, `SYS_CHROOT`), plus `IPC_LOCK`, plus `SYS_NICE` when the task's runtime is `sysbox-runc`. The child set is Docker's default set without `AUDIT_WRITE`, `MKNOD`, `NET_RAW`, `SETFCAP` and `SETPCAP`; the images testcontainers starts use `CHOWN`, `SETUID` and `SETGID` to drop from root to their own user (postgres) and `SYS_CHROOT` for sshd's privilege separation (the port forwarder). testcontainers' Vault module adds `IPC_LOCK`. Under `runc`, `SYS_NICE` is `denied`, because the real capability allows `SCHED_FIFO`, which the CFS quota does not throttle. Names are read as in the `CapDrop` row. `ALL`, and anything else, is `denied` |
| `HostConfig.CapDrop` | `ALL`, or a capability the daemon knows, in any case and with or without `CAP_`. Anything else the daemon refuses (an empty or padded name, `CAP_ALL`, an unknown name) is `denied`, and so is a name outside ASCII. The child's capabilities are rebuilt as a `CapDrop` of `ALL` followed by the child's own drops, canonical, and a `CapAdd` of the capability list moby's `TweakCapabilities` computes with the child set as the default, each name once: a drop of `ALL` keeps only the adds; otherwise the drops come off the child set, then the adds go on (`childPrivileges` in `create-fields.ts`). With `ALL` among the drops the daemon's capability list is exactly the adds, so the child's own drops don't change that list: the daemon still validates them, refusing a capability its environment lacks, and stores them in `HostConfig.CapDrop` |
| `HostConfig.GroupAdd`, `Init`, `ReadonlyRootfs`, `AutoRemove`, `ExtraHosts`, `Dns`, `DnsOptions`, `DnsSearch`, `ConsoleSize` | allowed |
| `HostConfig.SecurityOpt` | Each entry `no-new-privileges`, `no-new-privileges:true` or `no-new-privileges=true`; any other, one that turns it off included, is `denied`. Rebuilt as `["no-new-privileges"]`, so a child that sent none runs with it |
| `HostConfig.RestartPolicy` | `Name` is `""`, `no` or `on-failure`. `MaximumRetryCount` is allowed |
| `HostConfig.IpcMode` | `""`, `private`, `none` or `shareable` |
| `HostConfig.CgroupnsMode` | `""` or `private` |
| `HostConfig.NetworkMode` | `""`, `default`, `bridge` or `none`, or an owned network by name, id or id prefix, resolved and checked by its full id as a path's network ref is (Ownership) and rewritten to it; any other network is `not_found`, and so, before any lookup, is a ref with an empty, `.` or `..` segment or one that is not well-formed text (a lone surrogate), which cannot go into the lookup's path. `host` and `container:<id>` are `denied` |
| `NetworkingConfig.EndpointsConfig` | Keys are `default`, `bridge` or `none`, or owned networks, rewritten to their full ids as `NetworkMode` is; any other network is `not_found`, and two keys that name one network (by name and by id, and `default`, `bridge` and the bridge's id all naming `bridge`, as the daemon reads them) are `malformed` after the rewrite. A ref that resolves to the bridge, as testcontainers names it by id prefix, is forwarded as the bridge's full id. Each endpoint may set `Aliases` only, and its other fields fall under the zero rule, so compose's `GwPriority: 0`, `DNSNames: null` and `IPAMConfig: null` are dropped |
| `HostConfig.PortBindings` | `HostPort` must be empty or `"0"`. `HostIp` is rewritten on every binding, so a published port is not bound on the host's other interfaces. On a rootful daemon it becomes the IPv4 gateway of the `bridge` network, reachable from task containers and the host. On a rootless one (`name=rootless` in `GET /info`'s `SecurityOptions`) it becomes `127.0.0.1`: RootlessKit listens in the host's network namespace, where the gateway is not an address and the start would fail with `cannot assign requested address` |
| `HostConfig.Tmpfs`; `HostConfig.Mounts` with `Type: tmpfs` | allowed. A tmpfs mount may set `Target`, `ReadOnly`, `Consistency` and `TmpfsOptions`; any other mount field, `Source` included, is denied when non-zero |
| `HostConfig.Binds`; `HostConfig.Mounts` with `Type: volume` | The source must be an owned volume that already exists, its row and its labels checked as a path's volume is (Ownership): a volume the task does not own, or one missing, is `not_found`, so `docker run -v newname:/data`, which relies on the daemon creating the volume, fails. A `Binds` entry is `<name>:<path>` with at most the modes `rw`, `ro` and `nocopy` (compose sends `capproj_data:/data:rw`), its name in the local driver's grammar; `z`, `Z`, a propagation mode, an empty mode or a host path is `denied`. A volume mount names its volume in `Source`, and may set `Target`, `ReadOnly`, `VolumeOptions.NoCopy` and `VolumeOptions.Subpath`, a `Subpath` that is absolute or has a `..` segment `denied`; `VolumeOptions.Labels`, `VolumeOptions.DriverConfig`, `BindOptions` and any other field are `denied` when non-zero and dropped when zero, in any of the zero rule's forms (`Source: false` on a tmpfs mount included), since the daemon refuses a mount carrying another type's options even empty; a mount's own field of the wrong shape is `malformed`. Any other mount type is `denied`, and so is a create mounting more than 16 distinct volumes, which bounds the locks and inspects a create makes while it holds a cap slot. A source the task neither has a `created` row of nor is creating is `not_found` before the cap and the locks, so a create locks only names of its task's rows and of its task's own volume creates in flight, on any of its sockets. A name being created, as by a racing `docker volume create` of it, waits for that create's lock and is decided by the row re-read under it. The names being created are read before the rows, so a create that commits its row and settles during the read is seen by one of the two. The create holds each distinct source name's lock from its row re-read and inspect until it is answered, and sends nothing if its client goes, its task is torn down or 30 seconds pass before its checks finish, and a source inspect that 404s for a `created` row's exact `docker_id` moves that row to `gone` under it (Network and volume state machine) |
| `HostConfig.Runtime`, `CgroupParent` | overwritten from the scope |
| Every other field, including `Privileged`, `VolumesFrom`, `VolumeDriver`, `Devices`, `DeviceRequests`, `DeviceCgroupRules`, `PidMode`, `UTSMode`, `UsernsMode`, `Cgroup`, `Sysctls`, `MaskedPaths`, `ReadonlyPaths`, `Links`, `PublishAllPorts`, `OomKillDisable`, `LogConfig`, `StorageOpt`, `Annotations`, `MacAddress` and the `Blkio*`, `CpuRealtime*` and `KernelMemory*` families | `denied` when non-zero |

**Exec policy.** `[confirmed]` The body of `POST /containers/{id}/exec` is rebuilt the same way (`exec-policy.ts`). Allowed: `Cmd` (required, non-empty), `Env` (with the `SYSBOX_` rule), `WorkingDir`, `User`, `Tty`, `AttachStdin`, `AttachStdout`, `AttachStderr`, `DetachKeys`, `ConsoleSize` and `Detach`, which the daemon reads only from the start body but CLIs before 29 also send on the create. `Privileged`, or any other field with a non-zero value, is `denied`. On the task's own depth-0 container a non-empty `User` is `denied`, whatever it names, so the exec runs as the container's user; the proxy cannot resolve a name or uid inside it. The check runs once ownership has named the container; an exec into a child may name a `User`.

**Network and volume policy.** `[confirmed]` (`network-create-policy.ts`, `volume-create-policy.ts`). Both bodies are rebuilt the same way as a create body, under the same zero-value rule: a field outside the allowlist is dropped when zero, an empty list or map included, and `denied` otherwise. `CheckDuplicate`, which the daemon has ignored since API 1.44, is dropped. `Labels` are handled exactly as on a container create: keys starting with `cogmo.`, in any case, are dropped, and the Cogmo labels injected.

- **Network create** accepts `Name`, `Labels` and `Internal`, and `EnableIPv4` and `EnableIPv6` only as `false`, which is forwarded, and `true` is `denied`. An explicit `false` disables the family where absence leaves the daemon's default, which its default network options may set. `EnableIPv4` arrived in API 1.48, which documents setting it to `false` as needing the daemon's experimental features; an older daemon ignores the field. The create needs the task's live depth-0 row, its parent, and is `unavailable` without one. A `Name` that reads as a network id or an id prefix, lower-case hex of 1 to 64 characters, is `denied`, since the daemon resolves a network ref by full id, then by exact name, then by id prefix: a task's network so named would shadow another network's prefix, and once that network is gone, its full id (Residuals). Ids are lower-case and the prefix match is case-sensitive, so an upper-case hex name shadows nothing and passes. `Driver` must be `""` or `bridge`. `IPAM` is accepted only as the default: absent, zero, or `Driver` `""` or `default` with `Config` and `Options` empty or absent, the `{"Driver":"default","Options":{},"Config":[]}` the Docker CLI sends. `Options`, any other `IPAM`, `Attachable`, `Ingress`, `ConfigOnly`, `ConfigFrom` and `Scope` are `denied` when non-zero, because driver options and custom subnets reach host interfaces and routes. Both recorded clients pass: the Docker CLI 29.9.3 sends `Driver: "bridge"`, that default `IPAM`, `Options: {}`, `Labels: {}`, `Scope: ""`, `ConfigFrom: null` and `false` flags; compose 5.6.1 sends `Driver: ""`, `IPAM: null`, `Options: null`, its `com.docker.compose.*` labels and the same zero fields.
- **Volume create** accepts `Name` and `Labels`. `Driver` must be `""` or `local`. `DriverOpts` is `denied` when non-empty, because the local driver's `o=bind` is a host bind mount, and so is `ClusterVolumeSpec`. The Docker CLI 29.9.3 sends `{"Driver":"local","Name":…}`, or no `Name` for an anonymous volume, and compose 5.6.1 sends `Name` and its labels, with no `Driver` or `DriverOpts`. A `Name` that starts with `cogmo-`, in any case, is `denied`: Cogmo's own volumes (`cogmo-task-home-<task-id>`, the skills deps cache, `cogmo-cache-*`) use that prefix. The deps cache name is operator-configurable (`COGMO_SKILLS_DEPS_VOLUME`), so the configured name is also denied by exact match, whatever its prefix.
- **A volume create can return a volume that already existed.** The daemon's volume create is idempotent: an existing name returns 201 with the existing volume and its original labels. So a 201 whose `Labels` lack this task's `cogmo.root_task` is someone else's volume. The proxy answers `denied`, inserts no row, and never removes it. A network's 201 is only `{"Id", "Warning"}`; a network create always makes a new object, labelled as the policy wrote its request.
- **The rows** follow the Network and volume state machine (below). A failed network insert removes the network with a listing by its id and one remove (`insert-task-network.ts`). A failed volume insert removes nothing, because the 201 may name a volume the task already had. A rowless volume carrying this instance's label is left to the orphan pass.
- **Removal.** `[confirmed]` Every Cogmo removal of a container (reap, cascade, the create rollbacks) passes `v=true` (`kill-and-remove-container.ts`), and so does a task's `DELETE` of a child. Anonymous volumes, from `Volumes` or an image's `VOLUME`, therefore go with their container; a named volume stays (checked on Docker 29.9.3: a force remove with `v=true` takes a container's `Volumes` volume, and one without leaves it). Those volumes carry no labels and get no row, so no cap counts them and the orphan pass never sees them (Residuals).

**Upgraded streams.** `[confirmed]` Only a request that Node surfaces as an `upgrade` is raw-piped, only on a stream route (exec start, `/attach`, `/attach/ws`), only to the protocol its route takes, and only once its checks pass (container ownership, or an exec id created through the socket), under the canonical path `planStream` returns (`upgrade.ts`). Exec start and `/attach` take `Upgrade: tcp` and `/attach/ws` takes `Upgrade: websocket`, compared without case (RFC 9110 §7.8); any other value, a list or a version included, is `denied` before any lookup. The Docker CLI 29.9.3 sends `tcp` for `docker exec -it` and `docker attach`, as docker-modem does. The daemon switches an exec start or an attach to `tcp` whatever value it is sent, and refuses a `/attach/ws` handshake that is not `websocket` itself (checked on Docker 29.9.3), so on the first two the proxy's check is the only one. An upgrade on an unlisted route is `denied`, as any request there is, and so is one on a listed route that is not a stream route. Before the route is classified, an upgrade with `Expect` is `expectation_failed` (417), and one whose body is chunked (any `Transfer-Encoding`) is `malformed`: the CLI and docker-modem frame an upgrade's body by its `Content-Length`.

The upgrade goes to the daemon through Node's HTTP client (`upgrade-forward.ts`), with `Connection: Upgrade, close` and the request's body framed by its length: Node emits the upgrade once the headers are in and goes on parsing the body into the request rather than handing it over with what follows, so the proxy reads it from there, up to 1 MiB (`too_large`). Each header value is written back octet for octet, as latin1; names come from Node's view, lowercased, with some duplicates merged. Every byte the client sends after the body, with the request or later, is held until Node's client has parsed the daemon's response head. A `101` is relayed as it came (`101 UPGRADED` with `Upgrade: tcp` and the stream's `Content-Type` for exec start and attach, `101 Switching Protocols` with `Sec-WebSocket-Accept` for `/attach/ws`), the held bytes follow it to the daemon, and from then on the proxy pipes plain bytes both ways without understanding the protocol inside. Any other answer is read whole, up to 16 MiB, and relayed framed by its length, a 204 or 304 with no `Content-Length` (RFC 9110 §8.6), without the daemon's hop-by-hop headers and with `Connection: close`, and both connections end. One with no framing (an attach's hijacked error, a refused WebSocket handshake) is read to the daemon's close, so from a daemon that ignored `close` it would wait for the task's teardown. Go's server closes a connection after answering a request whose `Connection` holds `close`, and a `101` hands the connection over before that applies, so a refusal (a detached exec start's 200, a body it rejects with 400, a 404) ends the daemon's side too. Without `close` the daemon answers a refused exec start and parses the next request on the connection (checked on Docker 29.9.3), so the hold is what keeps the client's later bytes from a daemon that did not switch, whether or not it honours `close`. After a relayed refusal the proxy reads and drops what the client still sends until the client ends its side, or for 500 ms after the answer is flushed, as Go's server lingers after an answer that closes: a Unix socket closed with bytes unread resets, which a client sees after the answer as `ECONNRESET`, or as `EPIPE` on a write still in flight (a Node client that sent 1 MiB after the body did). A `101` without `Connection: Upgrade`, which Node's client does not take as a switch, gets the client a 502. The daemon's raw-stream `200 OK` answers only a start without `Upgrade`, which goes through `http.request`.

Task sockets are half-open: a client that ends its side once its request is complete still gets the answer, and one that ends it after the `101`, as `docker exec -i` does once stdin is spent, still reads the daemon's output. A client that hangs up during the checks looks the same as one that only ended its side, so its upgrade is forwarded too. A client connection that resets, or that the proxy destroys, before the daemon has answered closes the daemon request with it, logging nothing; one that only ended its side is not read while its bytes are held, so its end is noticed once the daemon answers (Residuals). A client that ends its side before the body is complete gets nothing back, since Node's HTTP server, still parsing the body, ends the connection, and nothing is forwarded, whether it ends before the checks finish or after. An upgrade pipelined behind a request still being answered closes the connection with nothing written, on a socket that serves or one being torn down: Node hands the connection over at the upgrade's headers, and any byte would land inside that answer. Every upgrade the proxy refuses is logged as a refused request is, those Node's parser refuses (`headers_too_large`) and the 502s below included. A daemon connection that fails before the daemon's response head is in, at the dial, by a reset, by a clean close or with an answer that is not HTTP, gets the client a 502, and so does a refusal that ends early or passes 16 MiB, unless the client is gone or the task is being torn down, when there is no one to answer. The daemon connection's end ends the client's, after the rest of the output, and a raw answer the proxy writes itself (a rejection, a 431 from Node's parser, a 502) releases the connection once it is flushed, and one it relays (a refusal) 500 ms after that, or 60 s after the write, whichever is sooner; a relayed refusal goes out in 16 KiB pieces, each once the one before it has completed, and its connection closes when a piece has waited 5 s with nothing received from the client. A piece completes at once while the socket's buffer has room, so only a client that has stopped reading holds one. A half-open connection whose client keeps its side open would otherwise stay open until the task's teardown.

`[confirmed]` Every other request goes through `http.request` as a normal request, whose response streams through `pipeline`, its status and headers sent at once rather than with the first body byte (an attached `docker run` blocks on a `wait`'s headers before it starts the container, and a quiet event stream sends no body): `logs` with `follow`, the distribution lookup, `events` through the event filter, and exec start and attach without `Upgrade`, whose JSON body is forwarded with them. The client connection stays under Node's parser, so a request pipelined after one of these is classified on its own. A raw pipe on a connection the parser still owns would not do: the parser goes on reading the client's bytes, the daemon reads them too on its kept-alive connection, and once the first request's response is detached from Node, answering the next one trips an internal assertion in Node's HTTP server, an uncaught exception. A client that ends its side is gone: Node's HTTP server ends an ordinary request's connection then, dropping an answer still owed, where Docker 29.9.3 answers a `_ping` after the client's end but ends a `wait` at once. A request whose client is gone by the time its checks pass is not sent, a child's `start`, `restart` and `DELETE` included, so they write no row; and one whose client goes before the answer is complete is closed at the daemon, except a container create and a child's `start`, `restart` and `DELETE`, which go on and write their rows (Child containers), and a network `DELETE`, which goes on, reads the answer and writes the row, as a volume `DELETE` does, which then releases its lock (Network and volume state machine). That close is the proxy's own, so it is neither logged nor answered as an upstream error.

**Child containers.** `[confirmed]` On a 201 to a create, the proxy reads the child's `Id` (a 64-character hex id) and inserts the child's `containers` row in `starting` before it answers, so every later request on the child finds the row that owns it. The row records the parent (the task's depth-0 row), depth 1, the task's `root_task_id`, `runtime`, `instance_id` and `ttl_expires_at`, the image as the task named it, the Cogmo labels the policy injected, and the effective `resource_limits` (CPUs from `NanoCpus`, or `CpuQuota` over `CpuPeriod`, 100000 when absent). A failed insert is answered `record_failed` at once, and its container is removed in the background, with its anonymous volumes, so a wedged daemon does not hold the answer; a 201 that cannot be read or names no id is `daemon_failed`; any other answer is relayed with nothing inserted. A create checks the task's own row before its policy's daemon lookups, so a missing or reaped one is `unavailable` with nothing sent, and reads the task's rows again after them for the cap, so a create that settled during those lookups counts as its row.

`start` and `restart` move the row to `running`, and `DELETE` to `exited`, on the daemon's 204 or on its 404 for a child already gone (Lifecycle row); the TTL, cascade, orphan and reconcile reaps then apply as to any row (Container state machine). A start stands when its row is `running`, or already `exited` because the child is gone; only a row a reap finished meanwhile has its container killed, and that start is answered 404. Once a child's `start`, `restart` or `DELETE` is sent, a client hang-up does not end it: the proxy reads the answer and writes the row. The row write is driven by the daemon's status line and does not wait for the body, so an answer cut short after the status still moves the row; the client gets the daemon's status when the body arrived whole, and `daemon_failed` when it did not. The proxy reaches the store and the daemon only through `ChildContainers`, which the boot stage builds with `storeChildContainers` over `insertChildContainer`, `markChildRunning`, `markChildExited` (which runs once more from `running` when a start moved the row after the ownership read) and `reconcileChildContainers`. A failed write is a value: `record_failed` (500) for an insert, `store_failed` for a transition, logged before the daemon's answer is relayed, and `store_failed` for the reconcile (`unavailable`).

A create is admitted once its checks pass and the cap has room (`in-flight-creates.ts`), and stays admitted until it is answered; one still reading its body or running its checks holds nothing up. A container create's volume-source checks are the exception: they run after admission, under the sources' name locks (Network and volume state machine → Volume name lock), so a create waiting for a lock or inspecting a source holds a cap slot and is one teardown's step 3 waits for. Those checks are bounded by 30 seconds, and cut off by the client's going and the task's teardown too; checks that bound ends are answered `unavailable`, with nothing sent. The store read of the volume rows is not cut off; one that returns past the bound ends the checks the same way. Once sent, an admitted create is bound to neither the client's connection nor the task's abort signal, only to its socket's create signal, which step 4 below fires, and to a 60-second deadline from the send over the rest of the create, the row insert included (`create-forward.ts`). Either cuts the create off: an unanswered daemon request is aborted, and after a 201 an unwritten row is abandoned, or never begun when the cut-off came before the 201 was read. A create past its deadline is answered 502. One cut off by step 4, or by `close`, has its client connection closed instead, unanswered, since teardown aborts the connections before the creates. Either way a container or network create's admission ends at once (a volume create's lasts until its record settles, below), and the container a 201 named is removed in the background, with its anonymous volumes; a removal the daemon refuses leaves a rowless container, which the orphan pass removes once the grace window has passed. An insert that commits after the cut-off has its row moved to `exited` once the container is gone, the removal retried first if the daemon refused it, so the row holds no place under the cap; a container the daemon is still removing (409) gets no retry, and the stale pass marks its row once the daemon lists it no more; if the daemon refuses again, the row stays `starting` until the cascade or the TTL pass reaps it, and should the `exited` write fail, the stale pass makes it. The daemon lays a create out in well under a second, and the bound sits inside the orphan pass's 2-minute grace, so no create answers 201 for a container that pass removed as rowless. `[confirmed]` A network or volume create is admitted and cut off the same way, its row insert raced against the cut-off. A volume create cut off before or during its insert is answered 502, and its admission, with a named create's name lock (Network and volume state machine → Volume name lock), lasts until that store call settles, so a late row cannot land past the cap; teardown's wait for it stays bounded. A named create's volume is not removed, since its 201 may name a volume the task already had, and an insert that commits later stands as a correct row. An unnamed create's volume, whose name its client never learned, is discarded once its insert has settled, when the create was cut off or its insert failed (a `record_failed` may follow a committed row): under the name's lock, waited for at most 5 seconds as the reaper passes do, the task's `created` row of the name is re-read and the volume inspected, and only a volume whose `cogmo.root_task` and `cogmo.instance` name this task and instance is removed, the row, if any, then moving to `reaped` as `gone`; an inspect 404 moves the row the same way, and a volume labelled for another task or instance is kept, the row moving to `reaped` as `superseded`, as `reapVolume` does. A 201 recorded as `foreign` or `other_instance` is never discarded, and neither is a volume a named create of its name answered 201 with while the discard was pending: the insert may have committed before its acknowledgement was lost, so a list can show the name and an exempt create recover the row. The proxy watches each unnamed create's name from its 201 (`pending-discards.ts`); a named create's 201 marks a watched name returned under the name's lock, and the discard checks the mark under the same lock. Until a named create returns it, a watched volume is not the task's: an inspect or `DELETE` of its name answers the daemon's 404, with no inspect and no write, a container create naming it as a source is answered the same 404 under the source's lock, and `GET /volumes` leaves it out until the discard has ended, whatever it did, so the task is never shown a volume the discard may remove; an answer with a row ends the watch too. The admission lasts until the discard finishes, and a discard that throws, a bug, is logged. Whatever the discard leaves (a busy name, a refusal, a failed call) goes, rowless, to the orphan pass, or with a row, to the TTL pass or the cascade.

**Teardown order.** `[confirmed]` `unregisterTask` tears a task's socket down in this order (`task-sockets.ts`), which the supervisor's cascade relies on; other sections point here:

1. Moves the socket from `serving`, with its scope, to `retiring`, and admits no more creates, so a request or upgrade on an open connection, or a create whose checks or cap reconcile finish now, gets `unavailable`. The state belongs to the socket, not the task id: a task registered again gets a new socket, on a path of its own, `<task-id>-<generation>.sock` with the generation a counter the process keeps, since a listener's close unlinks its path; the old socket's connections stay `unavailable`.
2. Stops accepting connections.
3. Waits for the admitted creates, container, network and volume creates alike, a volume create through its record and any discard, up to 30 seconds.
4. Aborts every connection, and any create still in flight with them.

A second `unregisterTask` for the task, or one during `close`, joins the teardown under way, so no caller's cascade lists the task's rows early. A create cut off by step 4 gets no answer: its client's connection is closed with the others. Cut off before the daemon answered, it leaves any container it made rowless, for the orphan pass once the grace window has passed; cut off after the 201, it has its container removed, and a row its insert commits after the cascade listed rows goes to `exited` as past the deadline. `close` waits for no create: it aborts every one at once, ends any teardown's wait, and resolves, for every caller, once every teardown has finished.

`TaskScope` carries the task's `resourceLimits`, which the create policy injects and caps, its `ttlExpiresAt`, which a child's row copies, and `anchor: { rowId, dockerId } | null`, the task's depth-0 container, which anchors ownership and is a child's parent and `cogmo.parent` label. It is `null` until the supervisor has inserted that row, when every request that checks ownership is `unavailable`. The supervisor sets it with `anchorTask`, naming the socket path `registerTask` answered, which reaches only that registration while it serves: a registration torn down meanwhile is `not_serving`, even when the task has registered again since, so it gets no new socket, a newer registration is never anchored to this container, and `create` reaps the container and throws. A `registerTask` for a task already serving replaces its scope but keeps its anchor unless the new scope names one, so a session's register before its row exists leaves a live session's socket anchored. Depth stays at 1: a child gets no socket, since host-path binds and `VolumesFrom` are denied, so it cannot create containers of its own.

**Which sessions get a socket** `[confirmed]`. `SessionSpec.dockerSocket: boolean` is required, so every caller states it. A coding task's session sets it to `true`. Every other session sets it to `false`: every skills session, so a skill's Python cannot reach the daemon, and coding teardown's salvage sessions, which run only git. Local-Docker registers a proxy scope and mounts the socket only for `true`, and a failed create releases only the registration it got, by the socket path its `registerTask` answered (`releaseTask`): scopes are keyed by task id, which a salvage session shares with its coding task, and the task may have registered again on a newer socket since, which the release leaves serving. Daytona ignores the field. `[proposed]` Every skills session also runs with `network: "none"` and reaches the egress proxy over an `egressSocket` instead of a network ([skills.md → Egress proxy](skills.md#egress-proxy-proposed) → One path); that socket follows the session's lifecycle as this one does ([skills.md → Session socket](skills.md#session-socket)).

**Residuals.**

- On a rootless daemon a task container cannot reach a child's published port. RootlessKit publishes it in the host's network namespace, so `<bridge gateway>:<mapped port>`, which testcontainers connects to from inside a container, is not reachable from the bridge, whatever `HostIp` says. A child's own bridge address and container port are. Tracked in `todo.md`.
- There is no aggregate cap. Each child may use up to the task's limits, so 16 children can hold 16 times the task's budget until slice-level enforcement is built (Hierarchical enforcement via cgroup parent, below). Nothing caps the images a task pulls or the disk they use.
- Networks draw from the daemon's address pools. With 8 per task, a handful of concurrent tasks can still exhaust a small default pool, and new networks then fail for everyone.
- A pull can move a shared local tag to the registry's current digest, under every task that uses that tag.
- `GET /info` exposes host details: kernel, CPU and memory, daemon configuration, registry mirrors and container counts.
- BuildKit stays denied (`/build`, `/session`, `/grpc`), so tasks cannot build images.
- Anonymous volumes are freed only when their container is removed. A child the task stops but keeps holds its anonymous volumes until the cascade or the TTL pass.
- A child that exited but was not removed still counts against the child cap until the task removes it or a reap does: the reconcile at the cap moves only children the daemon no longer has.
- Two live depth-0 sessions with a socket for one task are unsupported. They would share the task's one socket, whose anchor is whichever row `anchorTask` set last, so the other session's container and children stop being owned through it.
- The socket generation is a counter each process starts at 1, so a socket file a crashed process left under a generation the next one does not reach stays in `SANDBOX_PROXY_SOCKET_DIR`, bound to nothing. Tracked in `todo.md`.
- Networks and volumes created through the proxy before slice 5 carry no Cogmo labels and have no rows, so nothing ever collects them.
- Names leak existence. A container or network create with a taken name gets the daemon's 409, which names the holder's id. A volume create of a foreign name gets `denied`. Neither grants access.
- A task socket keeps at most 4096 exec ids, so a task that has created more cannot start its oldest exec through the proxy. Each exec create also costs the daemon an exec record, which the proxy does not cap.
- The network layer is outside the proxy. Every depth-0 container, and every child on `bridge`, shares Docker's default bridge with other tasks, and with skills workers until they run with `NetworkMode: none` behind a per-session socket to the egress proxy ([skills.md → Egress proxy](skills.md#egress-proxy-proposed)). They can reach each other's listening ports, and ports published on the gateway are reachable from every task. Per-task networks for depth-0 containers are tracked in `todo.md`.
- A registry name that resolves to loopback or a private address still reaches it on pull or distribution lookup: wildcard DNS such as `127.0.0.1.nip.io`, or the machine's own hostname; and a public registry can redirect a blob or manifest fetch, or name a token `realm` in `WWW-Authenticate`, there. No denylist closes this; an allowlist of trusted registries, tracked in `todo.md`, bounds it.
- A client that ends its side while its upgrade's later bytes are held is not read, so the proxy notices the end only once the daemon answers, and the daemon request stays open until then or the task's teardown (Upgraded streams).
- Nothing bounds the wait for the daemon's response head to an upgrade: it ends when the daemon answers or the task is torn down.
- `[confirmed]` A store call under the volume name lock, a read or a write, keeps the lock until it settles, so one that never answers stalls the name its holder holds and no others (Network and volume state machine → Volume name lock). A hung store call holds a volume create's place under the cap, named or unnamed, and a named create's name: a volume create cut off during its insert is answered 502 at its deadline, and both stay held until the insert settles. `[confirmed]` A container create holds one name per volume it mounts, and stalls them all.
- `[confirmed]` The orphan pass treats any `cogmo.managed` object whose instance is not live in this database as an orphan, volumes as containers, so one daemon serves one database: another deployment or test stack sharing the daemon loses its labelled containers, networks and volumes.
- `[confirmed]` `reapNetwork`, and the removal of a network whose row insert failed, look a network up by its exact id and then remove it by that id; the proxy's owned `DELETE` resolves the ref and then sends `DELETE /networks/<id>`. The Docker API has no remove conditional on the id, so a network that vanishes between the two, with another created under a name equal to its id, has that other network removed. The network create policy closes it for task-created networks by denying a name that reads as an id or an id prefix.
- `[confirmed]` The proxy's store calls have no execution deadline: the at-cap reconcile's transitions, a network `DELETE`'s row write before its answer is relayed, and every row read. A row lock held elsewhere, or a wedged connection, can therefore hold a create or a relayed `DELETE` until the store answers. Bounding them (a `statement_timeout`, or a per-call deadline) is tracked in `todo.md`.
- `[confirmed]` Network names are global to the daemon and not namespaced per task. Two tasks that bring up one compose project ask for one network name: the second gets a 404 on its inspect, since the first's network is not its own, and then the daemon's 409 on its create. A task picks another project name to work around it.
- `[confirmed]` A daemon that answers a volume inspect with a volume of another name gets `daemon_failed` from every reaper pass and discard, so the row stays `created` and each pass retries it, indefinitely, logging each time.
- `[confirmed]` A named volume create's row that commits after its cut-off, once the cascade has listed the task's rows, stands `created` until the TTL pass reaps it: teardown's wait for the create is bounded, so the cascade can run first.
- `[confirmed]` A container create cut off before its 201 releases its volume sources' locks while the daemon may still lay out the create, so a source removed in that window can come back as an unlabelled, rowless, unmanaged volume. The window is narrow: the daemon lays out a create in well under a second.
- Under `runc` a child has no `NET_RAW` or `SETFCAP`. `ping` fails in a child whose `ping_group_range` covers none of its groups, as under a rootless daemon, and `setcap` fails in every child: testcontainers' Vault module needs `SKIP_SETCAP=true` in its env.
- `sysbox-runc` in its default configuration gives a root process every capability in its user namespace, in a session or a child, whatever `CapAdd` and `CapDrop` say; it applies them only when configured to honour them. A task can't change how sysbox treats a child's capability fields, since the proxy denies every `SYSBOX_` variable. This rests on sysbox's documentation; every real-runtime test of the capability fields runs `runc`.

**Rollout.** Once slice 5 lands, no consumer depends on a field or route this spec denies, so it ships with no enforcement flag; the list below is that end state. One shape is refused by design: a volume mount whose named volume does not exist yet (`docker run -v newname:/data`) is `not_found`, where the daemon would create the volume; compose and testcontainers create their volumes first. A network `Name` of lower-case hex, short ones such as `db` and `cafe` included, is `denied` (Network and volume policy).

- The Claude CLI makes no Docker API calls, and `cogmo-devbase` ships no docker CLI (`images/devbase/Dockerfile`). A Docker client has to come from the repo under work, which in practice means testcontainers-node over dockerode. A Docker CLI the repo installs passes too, as the recorded CLI 29.9.3 create shows. Everything `dev/containers.ts` sends is allowed:
  - `name` (the port forwarder always sets one), `Env`, `Cmd`, and `ExposedPorts` with `PortBindings` (`HostPort: "0"`). dockerode sends these as both query and body, and the extra query keys are dropped;
  - user-defined networks (`/networks/create`, then the create naming the network in `NetworkMode`, or, with aliases, `/networks/{id}/connect` after it);
  - `PUT /archive` for copied files;
  - waits on logs (`GET /containers/{id}/logs?follow=true`), exec and HTTP, and health-check waits, which poll the inspect; the recorded run (`src/test/testcontainers-requests.ts`) calls neither `/containers/{id}/wait` nor `/events`, and names every container by its full id;
  - `GET /networks/bridge` for the gateway, and `exposeHostPort`'s connect to `bridge`.
- Ryuk needs a host-path bind of the socket, which is already denied, and optionally `Privileged`. `[confirmed]` Cogmo sets `TESTCONTAINERS_RYUK_DISABLED=true` in a coding session's env (`SessionSpec.env`, `agent/coding/task-sandbox.ts`) on a backend whose sibling containers go through the proxy (`siblingContainers: "host-proxy"`); on Daytona, Ryuk runs against the sandbox's own daemon. Each child has a row, so the cascade does Ryuk's job when the task ends.
- Skills sessions have no socket (`dockerSocket: false`).
- A testcontainers-node 12.2.1 container runs through a task socket end to end, its create, start, log wait, exec, stop and remove included, its row ending `exited` (checked on rootless Docker 29.9.3), as long as its wait needs no published port on a rootless daemon (Residuals).

**Test plan.** Unit tests in `src/sandbox/proxy/` run on a fake daemon socket: the shared harness `src/test/fake-docker-daemon.ts`, or `proxy.test.ts`'s own. Each asserts the status, and for a rejection that nothing reached the daemon.

- Create and exec policy `[confirmed]` (`proxy-create.test.ts`, `proxy-exec.test.ts`, `platform.test.ts`):
  - one test per denied field set to a non-zero value, and the same field zero-valued passing;
  - case variants (`hostconfig`, `HOSTCONFIG.privileged`) are read;
  - duplicate case-folded keys, a non-ASCII key, a `__proto__` key and a string `Memory` are `malformed`;
  - a caller's `cogmo.*` labels are replaced;
  - a `SYSBOX_` env entry is denied;
  - every `CapAdd` value outside the allowlist, Docker's defaults outside the child set among them, plus `ALL` and `cap_sys_admin`, is denied;
  - `SYS_NICE` is allowed under `sysbox-runc` and denied under `runc`;
  - a child's capabilities reach the daemon as a `CapDrop` of `ALL` followed by its own drops, canonical and once each, and the effective `CapAdd`, for no lists, a drop of `ALL` with and without adds, drops off the child set and a drop added back; a drop the daemon refuses (`""`, `" CHOWN"`, `CAP_ALL`, an unknown name) is denied; `SecurityOpt` reaches it as `["no-new-privileges"]` whether absent or in any of its on forms, and a form that turns it off is denied;
  - an exec into the task's own container naming any non-empty `User` (`root`, `0`, `0:0`, a uid, a name, a whitespace-only one) is denied before the exec create reaches the daemon, and an empty or `null` one is forwarded, as is any `User` on a child;
  - each resource cap absent or `0` (injected), at the limit (allowed), negative (`denied`) and above the limit (`denied`);
  - `MemorySwap` absent or `0` (set to `Memory`), equal (allowed), and `-1` with `Memory: 0` (`denied`);
  - `CpuQuota` with and without `CpuPeriod`, `CpuPeriod` alone, `NanoCpus` with `CpuQuota` (`denied`), and `NanoCpus` injected only when neither form is present;
  - an image whose `Config.Env` has a `SYSBOX_` key is denied;
  - the `PortBindings` rewrite on a rootful and a rootless daemon, and a fixed `HostPort`;
  - each `NetworkMode` form;
  - `ExposedPorts`, `Volumes`, `Tmpfs`, empty-valued labels and `Entrypoint: [""]` reach the daemon unchanged;
  - a body `name` is dropped and the query `name` forwarded;
  - on create, a query key other than `name` and `platform` is dropped;
  - a recorded testcontainers-node create request (`src/test/testcontainers-create-request.ts`), its duplicated query included, passes changed only by the injections, the dropped query keys and body `name`, `Image` rewritten to the inspected id and `PortBindings` bound to the gateway;
  - a recorded Docker CLI 29.9.3 create request (`src/test/docker-cli-create-request.ts`) passes the same way, its zero-valued and empty-list fields outside the allowlist dropped;
  - a recorded Docker CLI 29.9.3 exec create (`src/test/docker-cli-exec-request.ts`) passes, its zero `Privileged` dropped;
  - an image the daemon does not have gets `not_found` without a forward, and a failed lookup gets `unavailable`;
  - host platform forms (`Linux/x86_64` and `linux` on amd64, `linux/arm64/v8` on arm64) are forwarded, an empty `platform=` is omitted, and a non-host platform or variant is denied.
- Routes `[confirmed]` (`proxy-ownership.test.ts`, `proxy-routes.test.ts`, `registry-host.test.ts`, `proxy-network.test.ts`, `proxy-streams.test.ts`, `forward.test.ts`, `exec-ids.test.ts`, `router.test.ts`, `response-filters.test.ts`, `store-container-rows.test.ts`, on the harness in `src/test/proxy-harness.ts`), except where marked:
  - for each class, an owned ref is forwarded under its full id and canonical path, and so are the recorded testcontainers-node container and exec requests (`src/test/testcontainers-requests.ts`);
  - a sibling task's id, Cogmo's own container, an unknown id and an ambiguous id prefix all return the same 404, and so does a second depth-0 row of the task, such as salvage, which is also left out of `/containers/json` and whose events are dropped;
  - a name and a prefix both resolve;
  - depth-0 lifecycle routes and a depth-0 `PUT /archive` are `denied`;
  - list responses omit siblings and `/events` drops their lines; `GET /networks/bridge` lists only owned containers;
  - each Denied row, an unlisted path and a version prefix below `v1.44` are `denied`;
  - `[confirmed]` each import key on `POST /images/create` and a missing or empty `fromImage` are denied, and a pull is forwarded with only `fromImage`, `tag` and `platform`, empty ones dropped, and no body, whether it came with the recorded testcontainers JSON body, a form body carrying `fromSrc` or a chunked one; each rebuilt body reaches the daemon as `application/json`; every registry-host form named in the Images row is denied (`registry-host.test.ts`), and a pull of each kind and a distribution lookup on a sample of them get 403 without reaching the daemon;
  - an owned container's connect and disconnect on `bridge` are forwarded, the recorded port-forwarder connect included, and a container the task does not own gets 404;
  - a store failure returns 503; a request or an upgrade on a connection open during teardown returns `unavailable`, and `unregisterTask` waits 30 seconds for a create the daemon has not answered, then ends it (`proxy.test.ts`, `proxy-child-routes.test.ts`);
  - the hop-by-hop headers, and the headers a `Connection` value names, are dropped from the request and from the response, and a `Connection` naming `Content-Length` keeps the body framed as one request, and a chunked body on a `GET` reaches the daemon as that request's body; `Expect` is dropped from a forward whose body is piped, which Node has answered; a request with 99 headers is forwarded, and one with 100 or 101, or one header past 16 KiB, is 431 with nothing reaching the daemon;
  - the path normalisation and malformed escapes above are pinned, a body `Container` ref with an empty, `.` or `..` segment gets 404 before any lookup, a client that hangs up on a stats stream or an unanswered `wait` closes the daemon request, and a stream route whose daemon connection fails gets 502.
- Streams:
  - `[confirmed]` (`proxy-streams.test.ts`) a sibling's `kill` pipelined after an owned `GET /logs` or after a detached exec start without `Upgrade`, and a privileged create pipelined after `GET /distribution/{name}/json`, are each classified on their own (404, 403) and never reach the daemon, and an unlisted request sent while a followed `logs` stream, a distribution lookup or a detached exec start is held is answered 403 after it, in order; an upgrade on `logs` or the distribution lookup or an unlisted route is 403 with no daemon request, and one pipelined behind a held `logs` stream, on a serving socket or one being torn down, closes the connection with nothing written into the stream;
  - `[confirmed]` an upgraded exec start reaches the daemon with its body and `Connection: Upgrade, close`; after a detached start (200) or a body the daemon rejects (400), with the body also sent again raw, a privileged create pipelined behind it never reaches the daemon; a start that switches gets its `101`, the bytes sent with the request and after the `101` reaching the daemon once each, in order, after the body, whether the body came in one write or several, and a header octet outside ASCII reaching it as itself; a refused start sent together with opaque bytes reaches the daemon as exactly one request carrying its body, and none of those bytes reach its connection, while its answer is held or after the refusal; an upgrade with 99 headers is forwarded, one with 100 or 101, or one header past 16 KiB, is 431, one with `Expect` is 417, one whose body passes 1 MiB is 413, one whose body ends early is rejected with nothing forwarded and nothing answered, even when the client cuts it short while the checks are held, and each rejection is logged, a request or an upgrade with 101 headers once, as the parser refused it;
  - `[confirmed]` a client that ends its side after the `101` still reads the daemon's output, and one that ends it during the checks, or with the last of a body sent in parts, still gets the upgrade forwarded and answered; a task's teardown closes an upgrade whose body is still arriving with no unhandled error, and both connections of a live upgrade, held before the daemon's answer or after its `101`, appending nothing, and a connection whose client has stopped reading a relayed refusal; a rejection, one while the body is still arriving, a parser 431, a 502 and a daemon refusal each release a connection whose client keeps writing, the daemon's closing too after its refusal; a parser 431 behind a request still being answered closes the connection with nothing written; a stream the daemon ends first reaches a client still writing whole, and the connection is released; 20 concurrent requests on one task raise no listener-leak warning; a client connection already destroyed when the checks finish opens no daemon connection;
  - `[confirmed]` a `wait` or a quiet `/events` stream gets its status and headers before any body; a body that is not JSON is never quoted in the answer or the log; a body `Container` written `/name` resolves;
  - `[confirmed]` a client that is gone during the checks gets no exec create or `wait` sent, while a container create is sent all the same; an upgrade whose daemon connection fails, resets or closes cleanly before its response head, or that the daemon answers with a head that is not HTTP or that it cuts short, gets 502, logged as a rejection, and so does one the daemon answers `101` without `Connection: Upgrade`, or whose refusal ends early or is one byte past 16 MiB, while a refusal of exactly 16 MiB is relayed; a client that sent 1 MiB, or 200 KiB, after a refused upgrade's body reads the refusal and then the connection's end, with no error;
  - `[confirmed]` the bytes a client sends after an upgrade's body, with the request and while the daemon holds its answer, reach the daemon only after its `101`, once each and in order, and the stream bytes the daemon sends in the same write as its `101` reach the client right after it, the `101` carrying the stream's `Content-Type`; from a fake daemon that ignores `close`, a detached start (200) and a body it rejects (400) are relayed, a privileged create sent with the request or while the answer is held never reaches its connection, and both connections end; a refusal is relayed framed by its length with `Connection: close` and without the daemon's hop-by-hop headers, a chunked one included, a 204 or 304 with no `Content-Length`, and one with no framing reaches the client only once the daemon closes; a client that resets while the daemon holds its answer closes the daemon request, logging nothing, and one that ends its side then still gets the `101` and the output;
  - `[confirmed]` (`upgrade-forward.test.ts`) a client connection destroyed while the daemon holds its answer closes the daemon request, unlogged and unanswered; the task's signal closes the daemon request while the daemon holds its answer, unanswered and with the client left open, and both connections after the `101`; a relay that throws is logged with the task and path and closes both;
  - `[confirmed]` an upgrade to an unowned exec or container returns 404, and an owned `/attach` or `/attach/ws` upgrade is replayed under the full id, a WebSocket handshake reaching the daemon with its `Upgrade` and `Sec-WebSocket-*` headers and the daemon's `Upgrade: websocket` and `Sec-WebSocket-Accept` reaching the client; an unowned `/attach/ws` gets 404 before any forwarding;
  - `[confirmed]` exec start without `Upgrade` is handled as a normal request, with `Upgrade` and `Connection` stripped;
  - `[confirmed]` an exec start naming a protocol other than `tcp` (`websocket`, `h2c`, a list, a version), an `/attach` naming `websocket` and a `/attach/ws` naming `tcp` are 403 with nothing reaching the daemon, the attach routes before any store read, and an exec start or `/attach` naming `TCP`, a `/attach/ws` naming `WebSocket`, and the recorded Docker CLI 29.9.3 exec start and attach (`src/test/docker-cli-upgrade-requests.ts`) are forwarded; an exec start the socket did not create that asks for `websocket` is 403, not 404; an exec start or `/attach` with a chunked body is 400 with nothing reaching the daemon, and on an unlisted route a chunked body is 400 and `Expect` 417, before any lookup;
  - `[confirmed]` starting an exec this socket did not create returns 404, and a socket keeps at most 4096 exec ids, forgetting the oldest first (`exec-ids.test.ts`).
- Child rows `[confirmed]`, against the store on PGlite, the shared fake daemon, and for teardown the supervisor:
  - a create records a `starting` row with the scope's lineage, the image as named and the effective limits, and the child is then owned; with the task's own row missing or reaped it is 503 and nothing reaches the daemon;
  - a failed insert, an insert past the 60-second deadline or cut off by teardown, and a create the daemon does not answer in time each remove the container or leave it to the orphan pass, and answer 500 or 502; a cut-off create is answered, and its admission released, before its container's removal finishes; a store or driver failure is a value, and anything else (a column's schema, a Node `ERR_*`) is rethrown; an insert committed with its acknowledgement lost leaves a `starting` row;
  - `start` (204, 304) and `restart` (204) move the row to `running` and `DELETE` (204, 404) to `exited`, an answer cut off after its status line included; a start under a reaped row kills the container and answers 404, under an `exited` one it stands; a `DELETE` a start overtook still lands on `exited`; the write follows a client that hung up after the send, and no request goes for one gone before it;
  - a `start` body of nothing, `null` or `{}` and any `restart` body are sent as no body, and any other `start` body is denied; a `DELETE` whose `link` the daemon reads as false is forwarded and one it reads as true denied, as Docker 29.9.3 removes the container for `link=False`, `0`, `no`, `NONE`, an empty value, ` false ` and `link=0&link=1`, and answers 500 for `true`, `True`, `1`, `yes`, `x` and `link=1&link=0`; every `DELETE` and every Cogmo removal carries `v=true`;
  - the cap counts live children under any of the task's depth-0 rows and the creates admitted on any of its sockets, each once; at the cap, children the daemon no longer has free their places and stopped ones do not; concurrent and cross-registration creates past it are denied, and one whose checks or reconcile finish after the teardown began is 503;
  - teardown waits for admitted creates and no others, a second `unregisterTask` or `close` joins it, `close` waits for no create, a re-registration gets a socket of its own while the old socket's connections get 503, and a task torn down before its anchor update gets no socket and has its container reaped; an insert held past the cascade has its container removed and its late row moved to `exited`, the removal retried when the daemon refused it first, and left `starting` with no retry while the daemon is still removing the container (409); a failed create releases only the registration whose path it got;
  - the orphan pass gives a rowless container under a live or still-open instance 2 minutes and one under a closed instance none, two passes over one object make one transition, and every state a failure leaves a row in ends `exited`, `reaped` or as it was at the next tick, on either side of its expiry.
- Networks and volumes, with the store on PGlite (`proxy-network.test.ts`, `proxy-network-create.test.ts`, `proxy-volume.test.ts`, `proxy-volume-create.test.ts`, `proxy-create-sources.test.ts`, `store-task-networks.test.ts`, `store-task-volumes.test.ts`, `insert-or-supersede-volume.test.ts`), `[confirmed]` except where marked `[proposed]`:
  - a sibling task's network and one the task does not own get the daemon's 404 wording on inspect, `DELETE`, connect and disconnect, as a missing one does, and so does an ambiguous id prefix; only the task's `created` rows of this instance are owned;
  - a sibling's volume, Cogmo's, and a volume whose labels do not match its row get the daemon's 404 wording on inspect and `DELETE`, as a missing one does, with nothing forwarded;
  - `DELETE` on `bridge` is denied, and `GET` on `bridge` is forwarded with its `Containers` cut to owned containers;
  - an owned container's connect to an owned network is forwarded, both refs rewritten to full ids;
  - each network-policy deny (`Driver`, `Options`, a non-default `IPAM`, `Attachable`, `Ingress`, `ConfigOnly`, `ConfigFrom`, `Scope`, `EnableIPv4` or `EnableIPv6` `true`, and a `Name` that reads as a lower-case hex id or id prefix) is denied with nothing reaching the daemon, an explicit `false` for either family is forwarded, and a caller's `cogmo.*` labels on a network create are replaced;
  - each volume-policy deny (a `Driver` other than `local`, `DriverOpts`, `ClusterVolumeSpec`, a `cogmo-` name in any case, the configured `COGMO_SKILLS_DEPS_VOLUME` name without the prefix) is denied with nothing reaching the daemon, and a caller's `cogmo.*` labels on a volume create are replaced;
  - `NetworkMode`, an `EndpointsConfig` key, a `Binds` source and a `Mounts` volume source naming an owned network or volume are forwarded rewritten (networks to their ids), and an unowned or missing one is `not_found` in the daemon's wording, a network inspect 404 or a volume inspect 404 for a row's exact `docker_id` moving the row to `gone`; two `EndpointsConfig` keys naming one network are `malformed`, `default`, `bridge` and the bridge's id counting as one, and a bridge id prefix is forwarded as the bridge's full id; a `Binds` mode other than `rw`, `ro` and `nocopy`, a host path, a volume mount with no `Source`, a `Subpath` outside the volume, more than 16 distinct volumes, and a volume mount's `VolumeOptions.Labels`, `DriverConfig`, `BindOptions` or another type's options, are denied before any lookup; a failed row read or source inspect is `unavailable` with no create sent;
  - recorded Docker CLI 29.9.3 and compose 5.6.1 network requests (`docker network create`, `docker network rm` by name, and compose's `up` and `down` on one network, `src/test/docker-network-requests.ts`) and testcontainers-node 12's network create replay through the proxy: the create bodies pass changed only by the injections and the dropped zero fields, the label-filtered `/networks` list keeps the owned network, the pre-create inspect answered 404 moves nothing, and a `DELETE` by name and by full id moves the row to `removed_by_task`;
  - the recording's volume requests (`docker volume create` named and anonymous, `docker volume rm`, compose's `up` and `down -v`, `src/test/docker-volume-requests.ts`) replay through the proxy, compose's label-filtered `/volumes` list keeping the owned volume and its `DELETE` keeping `force=1`; and so do its container requests (`src/test/docker-compose-container-requests.ts`), the create forwarded with the project network rewritten to its id and its `Binds` unchanged;
  - a volume 201 that lacks this task's label is denied, inserts no row and removes nothing, and one labelled with another instance is `unavailable`; a 201 that is not a volume, or names another volume than the one asked for, is `daemon_failed` with nothing recorded;
  - a network 201 whose insert fails is `record_failed` and the network removed, and so is one cut off before or during its insert, the removal looking the network up by its exact id first; a network create once the task's row is reaped, its anchor still set, is `unavailable`;
  - a named create's volume 201 whose insert fails is `record_failed` with nothing removed, and one cut off before or during its insert is `daemon_failed`, the row it committed standing; an unnamed create's is discarded;
  - `insertOrSupersedeVolume` returns each outcome: `inserted`, `existing` for the task's own live row, `superseded` for another task's or instance's conflict-arm row when the 201 names this task and instance, `foreign` and `other_instance` with no write;
  - two concurrent creates of one volume name converge on one row (`proxy-child-rows.test.ts`); at the store, against real Postgres (`insert-or-supersede-volume.integration.test.ts`), the loser of two concurrent inserts of one name raises `40001` on its `ON CONFLICT`, and the transactor's retry lands on the conflict arm, as `existing` for the task's own row and `superseded` for another task's, and `insertOrRecoverVolume` tells the insert arm from the conflict arm by `xmax = 0` and infers the partial index under a generic plan;
  - the name lock: an ownership inspect's 404 waits for a create of the name that would return `existing`, a named create holds its name until its insert's store call settles, and an exempt create waits for a `DELETE` of the name and is then counted; the TTL pass's `reapVolume` waits for a holder of the name, such as a create that would adopt the row, then re-reads the row; a container create holds its volume sources until it is answered, waits 5 seconds for a held one and is then 503 with nothing sent, leaves the queue on its client's hang-up, and releases them when cut off before the daemon answers, by its deadline or by `close`;
  - a container create, with volume sources or none, and a network create whose client hangs up during their checks send nothing;
  - a network ref that is not well-formed text is `not_found` before any lookup; a tmpfs mount's `Source: false` and a volume mount's `Consistency: false` are dropped, and a mount's own field of the wrong shape is `malformed`; the checks' 30-second bound is cleared once they pass, so only the create's deadline is armed while the daemon answers;
  - a container create's source with no row that the task is not creating is `not_found` without taking its lock, even while another holds the name, and one whose unnamed create's discard is pending is `not_found` under its lock with no inspect; one the task's own volume create is making waits for it, and is served once that create commits its row, and so is one whose create commits and settles during the row check; the create's locks are held through the child row's insert; a client gone during the source checks, during the first of several inspects included, releases the names at once and gets nothing sent; checks that take 30 seconds are `unavailable` with nothing sent, and checks that took 20 seconds leave the create its full 60-second deadline from the send; a network create the daemon never answers is answered 502 at its deadline, its admission ended and no timer left; `Subpath` `a/` and `a//b` are forwarded;
  - an unnamed volume create takes no lock; a container create naming one volume twice (`-v data:/a -v data:/b`, or through `Binds` and `Mounts`) takes its lock once, and its nested ownership check runs under it without deadlocking;
  - a network `DELETE` whose client hangs up after the send still writes its row;
  - a volume create whose row insert hangs is answered 502 at its deadline, its admission held until the insert settles; a named create keeps its name until then, nothing is removed and the late row is correct; an unnamed create's volume is discarded only once its insert settles, under its name's lock, released on every path: removed with its late row moved to `reaped` as `gone`, a row committed before a `record_failed` reaped too, a volume labelled for another task kept with nothing written, nothing discarded after a `foreign` or `other_instance` record, a busy name leaving the volume, an exempt re-create of the name waiting for the discard, and one answered first keeping the volume; until then, and while the discard runs, an inspect, `DELETE` or list of the name does not show it, the watch released on every path; the 502 says whether the cut-off came before or during the row write; a 201 naming another volume does not echo the daemon's name; a create whose policy refuses it once teardown has begun is `unavailable`; an inspect answered for a volume of another name is `not_found`;
  - a network ref the daemon does not resolve within 5 seconds is `unavailable`, and an owned network `DELETE` whose reply it does not finish within 30 seconds is `daemon_failed`, a stalled body after a 403 writing nothing and one after a 404 moving the row to `gone`; a forward with no deadline is not cut off;
  - a request waiting for a name, behind another request's or a held lock, leaves the queue on its client's hang-up, sending nothing, and a named create whose client hangs up once it holds the name sends nothing; an inspect or `DELETE` whose client hangs up during its row read sends no inspect and writes no `gone`, and one gone during the inspect aborts it; the lock is released after a store failure, a daemon timeout, a cut-off (a `DELETE`'s and an inspect's by the task's abort) and a client hang-up before the send, waiters get it in order, a request that waits 5 seconds for a lock is 503, and a volume `DELETE` whose client hangs up after the send writes its row and only then releases;
  - `[confirmed]` after 5 seconds on a busy name, the TTL and orphan passes leave it to their next tick and reconcile to the orphan pass, while the cascade waits for it;
  - `[confirmed]` a reaper path that gets the lock re-reads its row and re-inspects the volume, and removes nothing when the row is no longer `created` or the labels no longer match;
  - `[confirmed]` the orphan pass and reconcile leave a listed volume no longer `cogmo.managed` or the listed instance's, move the name's `created` row to `gone` on a re-inspect 404, supersede a row the labels do not name, and judge the grace window by the re-inspected `CreatedAt`;
  - `[confirmed]` `reapNetwork` moves a row to `gone`, removing nothing, when no network has its exact id;
  - a proxy `DELETE` answered 204 moves the row to `removed_by_task`, and one answered 404, or an ownership inspect answered 404 for a row's exact `docker_id`, moves it to `gone` and answers the 404; a 404 on a name or an id prefix moves nothing; the daemon's 403 is relayed with nothing written, and so is the daemon's answer when the write fails;
  - a volume `DELETE` and ownership inspect move its row the same way, a name with no row moving nothing, and the daemon's 409 for a volume in use is relayed with nothing written;
  - the 9th network is denied, counting creates admitted and not yet answered and not counting container creates, and teardown waits for an admitted network create; at the cap, a counted row the daemon lists no network for by its exact id moves to `gone` and frees its place, and a failed or malformed listing counts every row, writing nothing;
  - the 9th volume is denied on the same terms, named or unnamed, and a volume create naming an owned row's name is admitted at the cap and counts zero while admitted; teardown waits for an admitted volume create;
  - `[confirmed]` the cascade removes a task's networks and volumes after its containers, and leaves a row `created` when the daemon refuses its removal as in use or fails it;
  - `[confirmed]` the cascade removes a network with an attached child, and a volume a child mounts (`supervisor.integration.test.ts`, below);
  - `[confirmed]` the orphan pass and reconcile reap networks and volumes of a dead or closed instance at once, and a rowless one of a live instance only once the grace window has passed by its RFC 3339 `Created` or `CreatedAt`; a `reaped` row of the same volume name does not count as its row;
  - `[confirmed]` `reapNetwork` returns `in_use` on a 403 and counts a 404 as removed; `reapVolume` supersedes without removing when the volume's labels do not match its row, transitions without removing on an inspect 404, returns `daemon_failed`, writing nothing, for an inspect naming another volume, as `reapListedVolume` does, and returns `in_use` on a 409;
  - `[confirmed]` every transition is a conditional UPDATE that returns `stale` on a second writer;
  - `[confirmed]` a store test: the CHECK rejects a `reaped` row without a reason and a `created` row with one, the partial index rejects a second `created` row of one volume name, and a reaped volume name can be created again.
- `[confirmed]` Integration tests in `supervisor.integration.test.ts`, on a real daemon under `runc`. Through a real task socket: a child created there is left running by the next reaper tick and removed by the cascade; a network and a volume created there, then a child naming both, run the child on the network by its id with its alias and the volume mounted, and the cascade removes the child, the network and the volume; a child's `SecurityOpt`, `CapDrop` and `CapAdd` are as the policy rebuilt them; and an exec naming `User: "0"` is refused on the task's own container and created on a child. A session has an empty `CapEff` and `NoNewPrivs: 1`, and a root-owned setuid binary run there as `nobody` keeps its euid.

**Slices.** The spec ships in this order, one PR per slice, tracked in `todo.md`. As each slice lands, its part of "Enforced today" is removed and its part of this section becomes `[confirmed]`. Every route a slice does not touch keeps today's behaviour until a later slice does.

1. **Create and exec policy** `[confirmed]`: the create and exec policies, the create query policy, the `v1.44` version floor on the create and exec routes (the two bodies this slice parses against 1.44 semantics; slice 2 extends it to every route), Ryuk disabled in coding sessions, and the deny matrix. Until slice 5, named-volume mounts are denied outright, and `NetworkMode` and `EndpointsConfig` accept only `default`, `bridge` and `none`. The child cap needs rows, so it arrives with slice 3.
2. **Ownership** `[confirmed]`: container and exec ownership, depth-0 lifecycle and `PUT /archive` denies, container list and event filtering, the canonical forwarded request with the version floor and the hop-by-hop strip, and default-deny for every path outside the route table, every request but an upgrade forwarded through `http.request` so that a pipelined request is classified on its own, an upgrade sent with its body and `Connection: Upgrade, close` so that a daemon that refuses it parses nothing after, and the `POST /images/create` query policy. Image, network and volume routes stay forwarded as today until slice 5, except `DELETE /volumes/{name}`, network connect and disconnect, and image imports. From this slice on, connect and disconnect are allowed only for an owned container on `bridge`, which testcontainers' port forwarder needs, and every other connect or disconnect is `denied`, as is `DELETE /volumes/{name}`. Unchecked, they would let a task delete another task's volume, attach a sibling's container to its network, or detach one from `bridge`.
3. **Child rows** `[confirmed]`: child rows, the child cap, the orphan pass's grace window, the teardown order, `v=true` on every Cogmo container removal and on a task's child `DELETE`, and the Lifecycle row's other child rules (a `start` body of nothing, `null` or `{}`, a true `link` denied on `DELETE`).
4. **Upgraded streams** `[confirmed]`: the `Upgrade` value each stream route takes, an upgrade on a route that is not a stream route `denied`, a chunked upgrade body `malformed`, and, as defence in depth behind `close`, the bytes after an upgrade held until the daemon's `101`, so that a refused upgrade ends both connections.
5. **Images, networks and volumes:** the registry-host rule `[confirmed]`, the network and volume policies with their caps, the Network and volume state machine and its migration, owned networks and volumes in the create policy, and the `bridge` inspect filter. Slice 5c `[confirmed]` brings the network routes: the network policy and cap, network ownership and its `gone` transition, the `bridge`, inspect and list filters, and the network rows. Slice 5d `[confirmed]` brings the volume routes: the volume policy and cap, volume ownership with its label check and `gone` transition, the volume list filter, the volume rows through `insertOrSupersedeVolume`, and the volume name lock's proxy holders. Slice 5e `[confirmed]` brings owned networks and volumes in the container create policy, under the volume name lock.

#### Builds `[confirmed]`

Builds are denied. The proxy could carry BuildKit's `Upgrade` to gRPC-over-HTTP/2 as plain bytes, but policy on build contents, such as which `FROM` registries are allowed or whether a `RUN` mounts host paths, would mean parsing the BuildKit gRPC session ([moby/buildkit](https://github.com/moby/buildkit), [`frontend/gateway/pb`](https://github.com/moby/buildkit/tree/master/frontend/gateway/pb)). That work is deferred until a task needs builds.

References: [buildkite/sockguard](https://github.com/buildkite/sockguard) (the ownership-label model and endpoint selection), [CpuID/dockerd-ci-proxy](https://github.com/CpuID/dockerd-ci-proxy) (label injection on create), [Tecnativa/docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) (endpoint categories to block).

### Reaper `[confirmed]`

Inngest cron, runs every minute (the cron floor). Three passes:

1. **TTL expired** — `WHERE ttl_expires_at < now() AND status IN ('starting','running')`. Kill post-order: children first (sort by `depth DESC`), then parent.
2. **Orphan detection** — `docker ps --filter label=cogmo.managed=true`. Anything present on the daemon but missing from the DB, or labelled with a dead `cogmo.instance`, gets killed. A container that is labelled with a live instance and has no row is skipped while its daemon `Created` time (Unix seconds in the listing) is under 2 minutes old. That covers the gap between a create and its row insert, in both the supervisor and the proxy. A container labelled with a dead instance is reaped at once.
3. **Stale DB rows** — containers in DB with `status IN ('starting','running')` but missing from `docker ps` get marked exited with no exit code.

Root-task cascade (not on cron — triggered by task completion/failure): once the proxy's teardown has waited for the task's admitted creates (Proxy Design → Teardown order), `WHERE root_task_id = $t AND status != 'reaped' ORDER BY depth DESC` → kill + remove, with `v=true`.

Every status write is a conditional transition from the status the pass read (Container state machine below), so a row a cascade or an overlapping tick finished first is left as it is. The TTL and stale passes count only the transitions they made; the orphan pass counts each daemon object it removed, so two overlapping passes over one dead-instance object each count it, with one transition between them.

Every pass and the cascade reap networks and volumes after their containers, through the conditional transitions of the Network and volume state machine.

### Lifecycle `[confirmed]`

Task startup (`LocalDockerSandboxClient.create`):

1. For a session created with `dockerSocket: true`, the proxy registers a socket for the task, `${SANDBOX_PROXY_SOCKET_DIR}/T-<generation>.sock`, with a scope whose `anchor` is `null`, since the task container has no row yet, so the container can mount it at `/var/run/docker.sock` from its first instant.
2. The daemon creates the task container: `HostConfig.Runtime`, labels, binds, cgroup parent, and the task socket as a `Mounts` entry of type `bind`. A bind mount whose source is gone fails the create (`bind source path does not exist`), where a `Binds` entry would have the daemon create a directory at the socket's path when the container starts (checked on Docker 29.9.3), so a registration torn down since step 1 fails here. A failure releases the registration it got, if any and if it still serves.
3. A `containers` row is inserted with the daemon's `docker_id`, `status = 'starting'`. A failure kills and removes the container, with `v=true`, and releases the scope it registered, if any, before the error propagates.
4. A registered scope gets its anchor, the row id and docker id, with `anchorTask`, which names the socket path step 1 answered: the anchor of the task's ownership and the parent of its children's rows. A registration torn down since step 1 is not anchored, whether or not the task has registered again; `create` then reaps the container (`cascade`) and throws, and no socket is opened that nothing would mount.
5. The daemon starts the container and the row moves `starting → running`. A start failure reaps the container (`start_failed`).

Task teardown (`deleteByTaskId`):

1. The proxy's `unregisterTask` (Proxy Design → Teardown order), which waits for the admitted creates only, so a child created during teardown has its row before the next step lists the task's rows, and never for a stream (`logs -f`, `/events`, attach, exec), which ends with the socket's connections. A failure here is logged and the cascade runs all the same.
2. Cascade reap of every row in the task scope that is not `reaped`, depth DESC (`cascade`).

`[proposed]` A session with an `egressSocket` gets its socket the same way: listening before step 2 of startup, mounted with a `Mounts` bind that refuses a missing source, and closed and removed after the container at teardown ([skills.md → Session socket](skills.md#session-socket)).

### Container state machine `[confirmed]`

**Unit.** One `containers` row, keyed by its `id`; `docker_id` is the daemon's name for the same object and is UNIQUE. Every status write is a conditional UPDATE on `id`.

**States** — the `container_status` pgEnum:

| State | Meaning |
|-|-|
| `starting` | Row inserted; the daemon has the container; `start` has not completed |
| `running` | `start` completed; `started_at` set |
| `exited` | The daemon no longer has the container, and no reap removed it: a task may have, through the proxy, or something outside Cogmo; or the proxy did, for a create cut off before its row insert committed, and the row that committed late followed it |
| `reaped` | Cogmo killed and removed the daemon object; `reaped_reason` says why. Terminal |

```mermaid
stateDiagram-v2
  [*] --> starting: create / proxy create (daemon has the id)
  starting --> running: start completed
  starting --> reaped: start failed / torn down before its anchor / TTL / cascade / orphan / reconcile
  running --> reaped: TTL / cascade / orphan / reconcile
  running --> exited: missing from the daemon / proxy DELETE
  starting --> exited: missing from the daemon / proxy DELETE / late row of a cut-off create
  exited --> reaped: TTL / cascade / orphan / reconcile
  reaped --> [*]
```

| From | To | By (reason) | Guard | Writes |
|-|-|-|-|-|
| — | `starting` | `create` | `INSERT`; `docker_id` UNIQUE | row |
| `starting` | `running` | `create`, after `start` | `WHERE id = $1 AND status = 'starting'` | `started_at` |
| `starting` | `reaped` | `create` (`start_failed`), after kill + remove | `status <> 'reaped'` | `exited_at`, `reaped_reason` |
| `starting` | `reaped` | `create` (`cascade`), after kill + remove, when its anchor update finds its registration torn down | `status <> 'reaped'` | `exited_at`, `reaped_reason` |
| `starting`, `running`; `exited` when the stale pass, a proxy `DELETE` or a cut-off create's late-row write wrote it after the pass read the row | `reaped` | reaper TTL pass (`ttl_expired`) | `status <> 'reaped'` | `exited_at` (`coalesce`), `reaped_reason` |
| `starting`, `running`, `exited` | `reaped` | `deleteByTaskId` (`cascade`) | `status <> 'reaped'` | `exited_at` (`coalesce`: kept when the row was `exited`), `reaped_reason` |
| `starting`, `running`, `exited` | `reaped` | reaper orphan pass (`dead_instance`), boot `reconcileCrashedInstances` (`crash_reconcile`), for a listed daemon object with a row | same | same |
| `starting`, `running` | `exited` | reaper stale pass, for a row whose container the daemon's listing lacks | `status = <read status>`; a row a start moved `starting → running` after the read is `stale`, and the next tick's pass writes it from `running` | `exited_at` |
| `starting`, `running` | `exited` | the reconcile of a create that finds the child count at 16, for a child the daemon answers 404 for | `status = <read status>`, and once more `status = 'running'` when a start moved it there meanwhile | `exited_at` |
| — | `starting` | proxy create, after the daemon's 201, once the child cap read before the forward passed | `INSERT`; `docker_id` UNIQUE | row: parent = the task's depth-0 row, depth 1, the task's lineage and TTL |
| `starting`, `running` | `exited` | a proxy create cut off before its insert committed, once its container is gone, the removal retried if the daemon refused it (`cut_off_create`); a container the daemon is still removing (409) leaves the row to the stale pass | `status = 'starting'`, and once more `status = 'running'` when a start moved it there meanwhile | `exited_at` |
| `starting` | `running` | proxy `start`, after the daemon's 204, or its 304 for a container already running; proxy `restart`, after its 204 | `WHERE id = $1 AND status = 'starting'` | `started_at` |
| `starting`, `running` | `exited` | proxy `DELETE`, after the daemon's 204, or its 404 for a child already gone: the task removed it, Cogmo only relayed. Also a `DELETE` naming a live child by its full id whose ownership inspect the daemon answers 404: the row moves and the `DELETE` is not forwarded. The row does not record which path wrote `exited`: the task's `DELETE`, the stale pass, the cap's reconcile or the cut-off rollback. Each means the daemon object went with no reap (State, above), Cogmo removing it itself only in the cut-off rollback, and nothing branches on which; the cause is logged, not stored, a residual tracked in `todo.md` | `status = <read status>`, the status the ownership check read, and once more `status = 'running'` when a start moved it there meanwhile | `exited_at` |

Every reap kills and removes the daemon object, with its anonymous volumes, *before* the transition (Failure modes below), and its guard is `status <> 'reaped'` rather than the status the pass read: a reap is legal from every live state, and a row another path moved forward meanwhile (`create` committing `starting → running` while a cascade kills) must still land on `reaped` — the container is gone. **Illegal**, so the store's `ContainerTransition` type does not express them: anything out of `reaped`; `exited → running`; `running → starting`.

The transition is `SandboxStore.transitionContainerStatus(tx, { id, at } & ContainerTransition)` — `{ from, to }` for `running` and `exited`, `{ to: "reaped", reason }` for a reap — returning `{ kind: "transitioned" } | { kind: "stale"; status }`, the shape of `DrizzleCodingStore.transitionTaskStatus`; a missing row throws, since every caller holds a row it read and rows are never deleted. One use case per transition: `markContainerRunning` (`src/sandbox/mark-container-running.ts`), `markContainerExited` (`src/sandbox/mark-container-exited.ts`, for the stale pass; the proxy's `exited` writes go through `markChildExited` below, whose `logExit` logs which cause wrote them) and `reapContainer` (`src/sandbox/reap-container.ts`; `reapDiscoveredContainer` for a daemon object whose row may be missing). The proxy's insert is `insertChildContainer` (`src/sandbox/insert-child-container.ts`), which removes the container when the insert fails or is cut off, and moves a row that commits after a cut-off to `exited` through `markChildExited`; its `start` is `markChildRunning` (`src/sandbox/mark-child-running.ts`), whose outcome is `started` for a row it moved, found `running`, or found `exited` because the child is gone, with nothing removed, and `reaped` for a row a reap finished, whose container it has removed; and its `DELETE`, the cap's reconcile and the cut-off rollback go through `markChildExited` (`src/sandbox/mark-child-exited.ts`), which makes the `exited` transition from the status read and once more from `running` when a start moved the row meanwhile, and logs it by its cause (`logExit`). Both catch only the transition as `store_failed`, so a bug after it rejects. `stale` is an expected outcome, never an `Err`: another path finished the row first. The TTL and stale passes log it at debug and do not count it, while the orphan pass counts each daemon object it removed; `markContainerRunning` logs it at warn, because `create` then removes the container it started and throws.

**Reason.** A reap carries its reason — `ttl_expired | cascade | dead_instance | crash_reconcile | start_failed`, the store's `ContainerReapReason` — and the transition's UPDATE writes it to `reaped_reason`, a nullable `container_reaped_reason` column that `chk_containers_reaped_reason` ties to the status (state-machines.md → "A failed or skipped state records why"). Nothing on a row reaped before the column existed records why, so the enum's sixth value, `unknown`, is theirs: the migration writes it, and `ContainerReapReason` excludes it so no reap can. A stale reap leaves the first writer's reason, as it leaves its `exited_at`.

**Failure modes.**

| Crash point or race | Row | Daemon | Why safe, or the residual |
|-|-|-|-|
| Daemon create succeeds, row insert fails | none | container | `create` kills and removes it, with `v=true`, and releases the scope it registered, if any. If the remove fails too, the orphan pass removes a labelled container with no row once the grace window has passed |
| Process dies between create and insert | none | container, labelled with the dying instance | The dying instance's row stays open, so the next instance's orphan pass counts that instance live and gives the rowless container the grace window. Boot reconcile, which reaps every container labelled with another open instance, removes it if it runs first, and closes the instance row even when the removal failed, so the next orphan tick, seeing the instance dead, removes it at once |
| A reaper tick lists the daemon while a live `create` is between `createContainer` and the row insert | none, yet | left alone | The grace window skips a rowless container labelled with the live instance that is under 2 minutes old, and the gap is one DB round trip |
| The `create-container` step retries after `create` threw | the failed attempt's, terminal or absent | removed by the failed attempt | The retry creates a new container and row for the same task; `tryResumeByTaskId` skips terminal rows. What a failed attempt could not remove follows its own row here (`start` throws; insert fails) |
| Process dies between insert and `running` | `starting` | created or running | A crashed instance keeps `stopped_at` NULL, so the reaper's orphan pass counts it live and its rows are never orphans. The next boot's `reconcileCrashedInstances` reaps every container labelled with an open prior instance, then closes those instance rows, so the orphan pass retries anything reconcile could not kill. `tryResumeByTaskId` resumes only a daemon container that reports `running` |
| `start` throws | `reaped` | removed | `start_failed`. Residual: if the kill + remove throws, the row stays `starting` over a stopped container, and the TTL pass reaps it at expiry |
| `starting → running` is `stale` | `reaped` or `exited` | removed by `create` | A TTL pass (short TTL) or a cascade reaped the row mid-start, or the stale pass found it missing. `create` kills and removes the container it started — neither the TTL nor the stale pass looks at such a row again — releases the scope it registered, if any, and throws. Residual: if the daemon refuses that kill, the container stays on the daemon under a terminal row and a live instance label, which the TTL, stale and orphan passes all skip until the instance row closes |
| A second live process shares the database | its rows | its containers | Invariant: one `cogmo serve` per database. Reconcile reaps every container labelled with an *open* instance other than its own and closes those rows, so a second live process — old and new serves overlapping on a deploy, or a `cogmo skills` command whose `bootstrapCliSandbox` row is open when a serve boots — loses its containers, and once its row is closed the orphan pass kills every container it creates on the next tick. The CLI runs no reconcile, so it never closes serve's row, and it closes its own on exit; a crashed CLI's row stays open, and its last session lingers until the next serve boot ([skills.md → Register-time CPython checks](skills.md#register-time-cpython-checks-confirmed-except-where-marked)). A liveness check by host and pid is the follow-up (`todo.md`) |
| The task is torn down while `create` is between the row insert and its anchor update | `reaped` | removed | The cascade lists the new row and reaps it. `anchorTask` then finds no serving registration, so `create` reaps the container again, its kill and remove 404s tolerated and the transition `stale`, opens no socket, and throws |
| A `create` fails after the task was torn down and registered again on a newer socket | the failed create's, as its failure leaves it | as its failure leaves it | The rollback releases the registration by the socket path its own register answered, which no longer serves, so the newer registration keeps serving its own create |
| The task is torn down and registers again while a slow `create` is between the row insert and its anchor update | the slow create's `reaped`; the newer registration's unanchored until its own create anchors it | the slow create's removed | `anchorTask` names the socket path the slow create registered, which no registration serves any more, so it is `not_serving` and the newer registration keeps its own scope; the slow create reaps its container and throws, as above |
| `deleteByTaskId` or a TTL pass reads a `starting` row, then `create` commits `starting → running` before the reap's transition | `reaped` | removed by the reap | The reap's guard is `status <> 'reaped'`, so it lands. Residual: `create` has already handed back a session over a removed container; the task's first exec fails with a 404 and the task fails rather than running on a removed container |
| `deleteByTaskId` and a reaper pass race on one row | `reaped` once | removed once; the second kill/remove sees 304/409/404, which both tolerate | The second transition is `stale`, logged at debug. `exited_at` is the first writer's |
| The daemon refuses a kill or remove (not 304/409/404) | unchanged | container | `killAndRemoveContainer` returns `DaemonError` and the row keeps its status. The reaper logs it, moves on, and retries next tick; reconcile logs it, moves on, and closes the instance row so the orphan pass retries each tick; `deleteByTaskId` rethrows it at the `SandboxClient` boundary |
| A reaper tick overlaps the next | as above | as above | Both read the same rows; the loser's transitions are `stale`. The TTL and stale passes count only the transitions they made, so their counts are exact per row; the orphan pass counts each daemon object it removed, a `stale` transition included, so two overlapping ticks can both count one object. `createSandboxReaper` sets no concurrency limit; overlap is safe by construction |
| Crash between kill + remove and the transition | `starting` / `running` | gone | A step or tick failing: the next tick reaps it in its TTL pass if it has expired (the kill and remove 404s are tolerated), which runs before the stale pass and leaves it out; otherwise the stale pass marks it `exited`. Either way the row over-reports a live container for at most one tick. Residual when the process itself dies: the row belongs to a dead instance, whose rows the TTL and stale passes never read, so it stays live-looking with no container. `tryResumeByTaskId` skips it on the inspect 404; nothing else reads it |
| Remove returns 409 (daemon removal in progress) | `reaped` | finishing removal | Self-heals as the daemon completes. Until then a `reaped` row with a live instance label is not an orphan and is left alone |
| Rows reaped before `reaped_reason` existed | `reaped`, reason `unknown` | gone | One migration, one transaction: the column, a backfill of `unknown` on reaped rows, the `exit_code` drop, then the CHECK, which validates every row. ADD COLUMN's ACCESS EXCLUSIVE lock holds off every other writer until commit, so nothing lands between the backfill and the CHECK; a failure rolls the file back whole |
| A process on the old build runs after the migration | its rows, unchanged | its containers | Every old-build container read and insert names `exit_code` and fails with `42703`, and a reap that reaches the UPDATE fails the CHECK after the kill + remove: the same live-looking row as "Crash between kill + remove and the transition"; see "A second live process shares the database". Because old-build queries name `exit_code`, a rollback to the previous build is not supported past this migration; observation.md sequences column drops a release later, and at single-user scale the simpler path is accepted |
| A coding task's teardown step is retried by the new build | `reaped` once | removed once | `deleteByTaskId` re-reads the task's rows and skips those already `reaped`; a row the old build touched is in one of the two states above and is reaped now if still live |
| `docker rm` outside Cogmo | `running` | gone | Stale pass → `exited` |
| `listContainers` fails in a tick | unchanged | unchanged | The stale pass is skipped: an empty listing is indistinguishable from "all gone" |
| The stale pass reads a `starting` row whose container is gone, then a start moves it to `running` | `running`, then `exited` | gone | The pass's write is from the status it read, so it is `stale` and not counted. The row over-reports a live container for one tick, and the next tick's pass marks it `exited` from `running` |
| The cap's reconcile reads a `starting` child the daemon answers 404 for, then a start moves it to `running` | `exited` | gone | `markChildExited` finds the write `stale` at `running` and runs it once more from there, so the child frees its place in this create's count rather than a tick later |
| Proxy create: the daemon refuses | none | none | The response is relayed, up to 16 MiB, and nothing is inserted |
| Proxy create: the daemon answers 201 and the row insert fails | none | container, then removed | The proxy answers 500 and the admission ends at once, and the container is killed and removed in the background, with `v=true`, so a wedged daemon holds neither. If the remove fails too, the orphan pass removes the container once the grace window has passed |
| Proxy create: the insert commits but its acknowledgement is lost | `starting` | removed by the rollback, or left | The proxy takes the insert for failed, removes the container and answers 500. The next tick reaps the row in its TTL pass if it has expired, and otherwise its stale pass marks it `exited`, which a later TTL pass leaves out and the cascade reaps. If the rollback's removal is refused too, the row stays `starting` over a created, never-started container: its row and live instance label make the orphan pass skip it, and the stale pass finds it listed. The task owns it, though it got a 500, and it lives until the cascade or its TTL |
| Proxy create: the daemon's response is lost after it created the container, its 201 names no container, or it has not answered within the 60-second deadline | none | container, or none | The proxy answers 502, aborting a request past its deadline, and the create's admission ends. A container the daemon made is rowless, and the orphan pass removes it once the grace window has passed |
| Proxy create: the 60-second deadline passes after the 201, before the row insert | none, or `starting` then `exited` if the insert commits late | removed, or left | The proxy answers 502 and the admission ends at once, so no create answers 201 for a container the orphan pass may remove as rowless, the deadline sitting inside its 2-minute grace, and no wedged removal holds the admission. The container is removed in the background; a removal the daemon refuses, or one the process dies during, leaves it rowless, and the orphan pass removes it once the grace window has passed. An insert that commits afterwards has its row moved to `exited` once the container is gone, the removal retried first if it was refused, so the row frees its place under the cap. Residuals: if the daemon refuses the retry too, the row stays `starting` over the container, which the row keeps from the orphan pass, until the cascade or the TTL pass reaps it; if the daemon is still removing it (409), the row stays `starting`, with no retry, until the stale pass finds it unlisted; if the `exited` write fails, the row is `starting` over nothing until the stale pass's next tick; if the process dies before either, the row belongs to a dead instance, as in "Crash between kill + remove and the transition" |
| Proxy create: the client is gone before its checks pass | none | none | Nothing is sent: a container, network or volume create checks for its client just before the send (`forwardCreate`), as every other request does. |
| Proxy create: the client goes after the create is sent, before the answer | `starting` | created, not started | The create goes on and is recorded all the same, and the answer goes nowhere. The task never learns the id, so the child stays `starting` until the cascade or the TTL pass reaps it |
| Two proxy creates race the child cap | at most one past the cap | containers | The count and the admission are one synchronous step, an admitted create counting as live, on whichever of the task's sockets it was admitted, a retiring one's included, until a store read returns its child's row, which then counts in its place: creates are admitted one at a time, and none counts twice. Only a create whose store read began before another's insert committed and whose decision came after that create settled can land past the cap: one past per such race, benign at single-user scale (store-pattern.md → admission caps) |
| The daemon does not answer a cap reconcile's inspect | unchanged | as it was | After 5 seconds, or at once when the socket's teardown aborts it, the child counts as live: the create is `denied` if the cap is still full, or `unavailable` once teardown has begun. A wedged daemon holds a create at the cap for that long, not for ever |
| A child removes itself (`docker run --rm`) | `starting` / `running`, then `exited` | gone | No `DELETE` passes through the proxy. The next tick's stale pass marks the row `exited`, or sooner the reconcile of a create that finds the count at 16, which inspects the task's live children and moves those the daemon answers 404 for, with the same conditional transition. A child that exited but was not removed is still listed and still counts until it is removed or reaped (Residuals) |
| Proxy create: the process dies between the 201 and the insert | none | container, labelled with the dying instance | The dying instance's row stays open, so the next instance's orphan pass counts it live and gives the rowless container the grace window. Boot reconcile reaps it, along with the instance's other containers, and closes the instance row even when a removal failed, so the next orphan tick, seeing the instance dead, removes what reconcile could not at once |
| A reaper tick lists a child between the 201 and the insert | none, yet | left alone | The grace window skips a rowless container labelled with the live instance that is under 2 minutes old |
| Teardown races an in-flight proxy create that settles within the wait | `starting`, then `reaped` | removed by the cascade | `unregisterTask` waits up to 30 seconds for the admitted creates before the cascade lists rows (Proxy Design → Teardown order), and a second teardown of the task joins the first rather than listing rows at once. An admitted create is bound to neither the client's connection nor the task's abort signal, so its insert lands even after the socket has closed. A create still reading its body or running its checks when the scope drops is not admitted: it gets `unavailable` and creates nothing |
| An in-flight create outlives the 30-second wait, or the process shuts down during it | none, or `starting`, then `exited`, after the cascade | container, or removed | Step 4 of `unregisterTask`, or the proxy's `close` at once, with no wait, cuts the create off, and the client's connection is closed with the others rather than answered. If the daemon had not answered, the container, if one was made, is rowless, and the orphan pass removes it once the grace window has passed. After a 201, the container is removed in the background, and an insert that commits after the cascade listed the task's rows goes to `exited`, as past the deadline |
| A request on an already-open keep-alive connection during teardown, or after the task registered again | unchanged | untouched | `unregisterTask` drops the socket's scope first, so the request, or an upgrade, is answered `unavailable` and nothing is forwarded. The scope belongs to the socket, so a registration of the task on a new socket does not revive the old socket's connections |
| Proxy `start` or `restart` is `stale` with status `running` | `running` | running | The child was stopped and started again. Its row left `starting` on the first start, so the proxy answers the daemon's 204 and writes nothing |
| Proxy `start` or `restart` is `stale` with status `reaped` | `reaped` | removed by the proxy | A TTL pass or the cascade reaped the row mid-start. `markChildRunning` kills and removes the container the daemon just started, and the proxy answers 404. Residual: if the daemon refuses that kill, the container runs under a reaped row and a live instance label, which the TTL, stale and orphan passes all skip until the instance row closes |
| Proxy `start` or `restart` is `stale` with status `exited` | `exited` | gone | The child is gone since the start: a `--rm` child that ran, exited and removed itself before the row write, which the stale pass or the cap's reconcile recorded. The daemon's 204 stands, and there is nothing to kill |
| Proxy `start` or `restart` succeeds and its transition write fails | `starting` | running | The proxy answers 204. The row under-reports `running`, which is harmless because every reap covers `starting` |
| The client hangs up during a child's `start`, `restart` or `DELETE` | as the daemon's answer leaves it | started, or removed | Once the request is sent, the proxy keeps it, reads the daemon's answer and writes the row as for a client still there: a start under a reaped row has its container killed and removed, and a removal moves the row to `exited`. A client gone before the request is sent, during the ownership lookup, gets none sent and no row written, except a child named by its full id whose inspect 404s: that row moves to `exited` whether or not the client is still there, since its container is gone either way |
| Proxy `DELETE` succeeds and the `exited` write fails | `starting` / `running` | gone | The next tick reaps the row in its TTL pass if it has expired, and otherwise its stale pass marks it `exited` |
| Proxy `DELETE` of a child the daemon no longer has (404) | `exited` | gone | A `--rm` child that removed itself, or one removed outside Cogmo. The row moves as for a 204, and the daemon's 404 is relayed. When the ownership inspect already 404s, the `DELETE` is not forwarded: a ref that is a live child's full id moves that row and is answered the 404; a name or an id prefix, which no row records, moves nothing, and the stale pass marks the row `exited` |
| The daemon's answer to a child's `start`, `restart` or `DELETE` is cut off after its status line | as the status leaves it | started, or removed | The row write is driven by the status line and does not wait for the body. A bodiless status (204, 304) is relayed as it came; a body cut short is answered `daemon_failed` once the row is written |
| Proxy `DELETE`'s `exited` transition is `stale` | `reaped`, or `exited` | gone | A reap finished the row first, and there is nothing left to write. A concurrent `start` that moved it `starting → running` after the ownership check read it leaves it stale at `running`, and the transition runs once more from there. A reap that read the row live and lands after the `DELETE`'s write takes `exited` to `reaped`, since its guard is `status <> 'reaped'`, keeping the `exited_at` |
| The task's depth-0 row finishes while its children are live | the parent `exited` or `reaped`, the children's rows live | children running | The stale pass marks a task container someone removed outside Cogmo `exited` and leaves its children's rows live; with the parent `exited` the children are still owned, though nothing is left to send requests, and with it `reaped` every request that checks ownership is `unavailable`, while a plain route such as `GET /version` is still forwarded. Every reap that ends a task covers its children: the cascade lists rows by `root_task_id`, the TTL pass reaps the live children, which carry the task's TTL, before a live parent (depth DESC), and leaves an `exited` parent to the cascade, and the orphan pass and reconcile go by instance label. A child's `parent_id` keeps naming the parent row, which is never deleted |
| A task names a sibling's container, or Cogmo's | unchanged | untouched | Nothing is forwarded, and the answer is the daemon's 404 for a missing container, so the existence of the target does not leak |
| The ownership read fails | unchanged | untouched | The proxy answers 503 and forwards nothing (fail closed) |
| A run is in flight across the deploy that enables child rows | the old instance's rows, reaped | removed | A deploy restarts `cogmo serve`, and the old instance's containers are reaped, by reconcile or by the orphan pass once that instance's row is closed. A resumed task gets a new depth-0 container, so every container that talks to the new proxy was created by the new build. The old build wrote no child rows, so nothing needs backfilling. The grace window covers live-instance labels only, so old-instance children are reaped at once |
| A task's tooling sends a field or route the allowlist rejects (Ryuk's socket bind, `--privileged`, a fixed host port, `docker build`) | none | none | The task gets a 403 naming the field or route. Its test run fails visibly, and nothing is created |

### Network and volume state machine `[confirmed]`

The inline `[proposed] (slice 5)` markers elsewhere in this doc become `[confirmed]` as each part lands.

**Unit.** One `networks` or `volumes` row, keyed by its `id`. `docker_id` is the daemon's name for the object: the network id, which is never reused, or the volume name, which can be. `networks.docker_id` is UNIQUE. `volumes.docker_id` is unique among `created` rows only, through a partial unique index on `docker_id WHERE status = 'created'`, so a reaped name such as compose's `<project>_data` can be created again. A row belongs to the task and instance it names (Proxy Design → Ownership); `parent_id` is lineage only.

**States**, the existing `network_status` and `volume_status` pgEnums:

| State | Meaning |
|-|-|
| `created` | The proxy inserted the row after the daemon's 201 |
| `reaped` | The daemon object is gone, or under a volume name another task or instance now holds; `reaped_reason` says why. Terminal |

```mermaid
stateDiagram-v2
  [*] --> created: proxy create (daemon 201; a volume's labelled with this task and instance)
  created --> reaped: proxy DELETE / gone / superseded / TTL / cascade / orphan / reconcile
  reaped --> [*]
```

**Reason.** `reaped_reason` is a nullable `sandbox_object_reaped_reason` column on both tables, one of `removed_by_task`, `gone`, `superseded`, `ttl_expired`, `cascade`, `dead_instance` and `crash_reconcile`, and a CHECK on each table holds `(status = 'reaped') = (reaped_reason IS NOT NULL)`. The enum is shared, and `superseded` occurs on volumes only. No production code inserts a network or volume row before this state machine, so neither table holds a row to backfill, and the migration is the one `pnpm db:generate` emits: the enum, both columns, both CHECKs, and the partial unique index on live `volumes.docker_id` in place of its UNIQUE.

| From | To | By (reason) | Guard | Writes |
|-|-|-|-|-|
| — | `created` | proxy network create, after the daemon's 201 | `INSERT`; `docker_id` UNIQUE | row: parent = the task's depth-0 row, depth 1, the task's `root_task_id` and TTL, this instance, the labels the policy injected |
| — | `created` | proxy volume create (`insertOrSupersedeVolume`), after a 201 whose labels name this task and this instance | `INSERT … ON CONFLICT (docker_id) WHERE status = 'created'::volume_status DO UPDATE`, the predicate a literal (`CREATED_VOLUME`), since Postgres cannot match a bound parameter to the partial index's predicate under a generic plan with a no-op SET, its `targetWhere` matching the partial index, returning the live row (inngest.md) | as for a network |
| `created` | `reaped` | proxy volume create (`superseded`), when the conflict arm returns a row of another task or instance: the 201 is labelled with this task and this instance, so the name holds a volume labelled for this task and the row's object is gone, whether or not this request created the volume | `WHERE id = $1 AND status = 'created'` | `reaped_reason`; then the new row, in the same transaction |
| `created` | `reaped` | proxy `DELETE`, after the daemon's 204 (`removed_by_task`) | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | proxy `DELETE` answered 404, or an ownership inspect answered 404 for a ref equal to the row's `docker_id` (`gone`); the request is answered with the daemon's 404 | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | reaper TTL pass (`ttl_expired`), cascade (`cascade`), orphan pass (`dead_instance`) and reconcile (`crash_reconcile`), after `reapNetwork`'s remove, whose 404 counts as removed, or after `reapVolume`'s inspect and remove (below) | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | `reapVolume` (`superseded`), when the inspected volume's labels do not match the row: another task or instance holds the name | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | proxy discard of an unnamed volume create's volume (Proxy Design → Child containers): `gone` once the volume is removed or its inspect 404s, `superseded` when its labels name another task or instance; a refused removal leaves the row | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | `reapNetwork` (`gone`), when no network has the row's exact id | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | the proxy's at-cap reconcile (`reconcileTaskNetworks`, `gone`), when a network create finds the count at 8 (rows plus admitted creates) and the daemon's listing by their ids has no network of this row's exact id | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |
| `created` | `reaped` | orphan pass and reconcile, through `reapListedVolume` under the name lock: `gone` when the re-inspect 404s; `superseded` when the re-inspected volume, still `cogmo.managed` and the listed instance's, has labels that do not name the row's task and instance | `WHERE id = $1 AND status = 'created'` | `reaped_reason` |

`SandboxStore.transitionNetworkStatus` and `transitionVolumeStatus` take the place of `updateNetworkStatus` and `updateVolumeStatus`. Each returns `{ kind: "transitioned" } | { kind: "stale"; status }`, and `stale` is an expected value, not counted. The proxy's `removed_by_task` and `gone` writes are one such transition each, a failure a `store_failed` value logged before the daemon's answer is relayed. A network's insert that fails is `record_failed`, and the proxy removes the network. One use case each for the rest:

- `insertOrSupersedeVolume` (`src/sandbox/insert-or-supersede-volume.ts`) takes the 201's labels and returns `{ kind: "inserted"; row }`; `{ kind: "existing"; row }`, the task's own live row from the conflict arm; `{ kind: "superseded"; row }`, the conflict arm's row of another task or instance reaped as `superseded` and the new row inserted; `{ kind: "foreign" }`, a 201 without this task's `cogmo.root_task`; or `{ kind: "other_instance" }`, a 201 labelled with this task and another `cogmo.instance`, whose old object still exists. A store failure is `Err(store_failed)`. The proxy relays the 201 for the first three, and answers `foreign` as `denied` and `other_instance` as `unavailable`, with no write and nothing removed, and an `Err` as `record_failed`, with nothing removed. A `stale` from the supersede UPDATE is an invariant violation and throws, because the conflict arm holds the row's lock until the transaction ends.
- `reconcileTaskNetworks` (`src/sandbox/reconcile-task-networks.ts`) lists the counted rows' networks in one call by their ids, bounded by 5 seconds and by the socket's signal, and moves each row with no listed network of its exact id to `gone`. It returns the rows still counted, a failed listing, or one that is not a list of networks with full ids, counting every row, and a failed transition `Err(store_failed)`.
- `reapNetwork` looks the network up by the row's exact id first: the daemon resolves a network ref by id and then by name, so a remove by the id of a network gone out of band could take another network named that id. With none, the row moves to `gone` and nothing is removed. Otherwise it removes the network, a 404 counting as removed, and transitions the row. It returns `{ kind: "reaped" } | { kind: "gone" } | { kind: "stale"; status } | { kind: "in_use" }`: `gone` for a network no longer there by its id, whichever path moved the row, `stale` only after a remove, and `in_use` for the daemon's 403 for a network with active endpoints; a failed lookup or any other refusal is `Err(daemon_failed)`, and a failed transition `Err(store_failed)`.
- `reapVolume` inspects the volume first. On a 404 it transitions the row and removes nothing by name. An inspect answered with a volume of another name is `Err(daemon_failed)`, with nothing removed or written, so the row stays `created` for the next pass; `reapListedVolume` and the proxy's discard read it the same way. When the volume's `cogmo.root_task` and `cogmo.instance` labels match the row, it removes the volume, a 404 counting as removed, and transitions the row. On a mismatch it transitions the row to `superseded` and removes nothing. It returns `{ kind: "reaped" } | { kind: "superseded" } | { kind: "stale"; status } | { kind: "in_use" }`, `in_use` for the remove's 409, and any other refusal as `Err(daemon_failed)`, a failed transition as `Err(store_failed)`.
- `reapDiscoveredNetwork` reaps a network the orphan pass or reconcile listed: through `reapNetwork` when it has a `created` row, and otherwise by the same lookup and remove with nothing written. It returns `{ kind: "removed" } | { kind: "gone" } | { kind: "in_use" }`, `gone` for a network no longer there by its id, which the passes do not count.
- `reapListedVolume` reaps a volume the orphan pass or reconcile listed, under its name lock: it looks up the name's `created` row and re-inspects the volume (table above), then removes a volume the pass's predicate still judges an orphan and moves a matching row to `reaped` under the pass's reason. It returns `{ kind: "removed" } | { kind: "in_use" } | { kind: "gone" } | { kind: "left" }`: `gone` for a re-inspect 404, `left` for a volume no longer `cogmo.managed`, no longer the listed instance's, or no longer an orphan.

**Volume name lock.** A keyed FIFO mutex, one key per volume name, in memory, serialises every path that reads what a name holds and then writes on it. The proxy and the reaper run in one process, so it covers both (Deployment Topology → Extracted sidecar). It is held:

- by a named volume create, from its cap read, where the exemption is decided, until its insert's store call settles. A create with no `Name` takes no lock for the create: the daemon picks a fresh random name;
- by the discard of an unnamed volume create's volume (Proxy Design → Child containers), from its row re-read through the row's transition. An exempt re-create of the name, which would adopt the row, waits for it;
- by a `DELETE`, from its ownership inspect through its transition;
- by any ownership inspect whose 404 may write `gone`, through that write;
- by a container create, on the distinct names of its volume sources (a name mounted twice, or through both `Binds` and `Mounts`, is locked once), taken in name order after its policy lookups, a row check that refuses a name the task neither has a `created` row of nor is creating, cap reconcile and admission, immediately before it re-reads its volume rows and inspects the sources, and held until the create is answered: the daemon's answer and, on a 201, the child's row insert or its cut-off. A source inspect that 404s for a name equal to a `created` row's `docker_id` writes `gone` under that lock;
- by every reaper path that removes or transitions a volume: `reapVolume` in the TTL pass and the cascade, and the orphan pass's and reconcile's volume removes. A reaper path holds one name at a time. The TTL and orphan passes try a name's lock for 5 seconds and leave a busy name to their next tick, and reconcile leaves it to the orphan pass. The cascade waits for the lock, since the TTL pass never reads another instance's rows; every holder's bounds limit that wait. Once it holds the name, a reaper path re-reads the row by id and goes on only while the row is `created`, then re-inspects the volume and checks its labels against the row; the orphan pass also checks the re-inspected `CreatedAt`, not the listing's, against the grace window. A row that is no longer current is `stale`, and a volume that no longer qualifies is left, with nothing removed. The orphan pass and reconcile take the lock after their listing and before the has-a-row lookup.

A check nested inside a holder's work (a create's ownership inspect of a source it has locked) runs under the caller's lock and does not take it again. Every daemon call made under the lock is bounded: the proxy's inspects by 5 seconds, as the child cap's reconcile is, a forwarded volume `DELETE` by 30 seconds, an admitted container or volume create by its 60-second deadline, and each reaper daemon call by 30 seconds. A cut-off create's background container removal runs after the release, outside the lock. A proxy request waits at most 5 seconds for a name's lock, then answers `unavailable` (503). A container create takes its names one at a time, waiting up to 5 seconds for each while holding the earlier ones, so it holds its first source for at most 5 seconds per later name, plus its inspects, all within 30 seconds, and then for its send, within its 60-second deadline.

Every holder releases the lock on success, on any `Err` or throw, at its deadline, on a cut-off, on the task's abort and, before its request is sent, on the client's hang-up. A proxy request waiting for a name leaves the queue on its client's hang-up or its task's abort, and one that holds the name by then sends nothing; a volume ownership inspect is bound to the request, so a client gone during the row read or the inspect gets no inspect and writes no `gone`; waiters are served in FIFO order, and a name's entry is dropped once it has no holder and no waiter. Two exceptions: a `DELETE` already sent goes on after a hang-up and releases once its row is written, and a pending store call, a read or a write, keeps the lock until it settles. On the task's abort a sent volume `DELETE` is cut off and releases; the cascade's `reapVolume` then re-reads and re-inspects under the lock, so the `DELETE`'s late transition, if any, is `stale`. A store call under the lock that never answers therefore stalls the names its holder holds, and no others (Residuals). A container create cut off before the 201 releases its sources at once, though the daemon may still lay out the create after the abort, so a source removed in that window can come back as an unlabelled, rowless, unmanaged volume (Residuals).

Networks need no lock, since a network id is never reused.

The TTL pass, the cascade, the orphan pass and reconcile reap networks and volumes through `reapNetwork` and `reapVolume`, each after the containers it covers, so endpoints and mounts are gone first; the other sections point here for that order. `in_use` and an `Err` leave the row `created`: a pass logs them and retries next tick, and the cascade logs them, leaving a row of this instance to the TTL pass. The cascade reaps them even past a refused container or a failed row read, then rejects. The orphan pass and reconcile list `cogmo.managed` networks and volumes, the orphan pass reading the live instances after each listing. An object labelled with an instance that is not live is reaped at once, and one labelled with a live instance and no `created` row once the grace window has passed, timed by RFC 3339 times rather than a container's Unix seconds: a network's `Created` from the listing, and a volume's `CreatedAt` from its re-inspect under the lock. Each pass also looks up a network or volume row by `docker_id`; both lookups by `docker_id` match only `created` rows.

| Crash point or race | Row | Daemon | Why safe, or the residual |
|-|-|-|-|
| Volume 201 without this task's label (an existing volume) | none | untouched | `foreign`: the proxy answers `denied`, inserts nothing and removes nothing, so another task's volume and Cogmo's are never taken over |
| Two creates of one volume name | one `created` row | one volume | The name lock runs them one after the other, and the second lands on the conflict arm (`existing`). Behind the lock, the store converges too: the loser's `ON CONFLICT` raises `40001`, which the transactor retries up to three attempts in all, a retry taking the conflict arm, or the insert arm if the competing row was reaped meanwhile |
| An ownership inspect 404s for a volume name while a create of that name runs | `reaped` (`gone`) then a new row, or the create's row | the create's volume | The name lock holds the inspect through its `gone` write, so it sees the name before the create, and the create then inserts a fresh row, or after it, and sees the volume. Unserialised, a stale 404 would reap the row the create just returned as `existing` |
| An exempt create (its name an owned row's) and a `DELETE` of that name | as the second leaves it | as the second leaves it | The exemption is decided under the name lock. Before the `DELETE`, the create returns `existing` and the `DELETE` then removes the volume; after it, the row is `reaped`, so the create is not exempt and counts toward the cap. Unserialised, a `DELETE`'s transition could reap the row a re-create had just returned |
| A reaper path and a create that would adopt the row (`existing`) | `reaped`, then a fresh row; or the create's row, then `reaped` | as the second leaves it | `reapVolume` and the orphan pass's and reconcile's removes hold the name lock from their row re-read through the transition, so a create either returns the row before the reap, which then removes the volume, or finds it `reaped` and inserts a fresh row over a fresh volume. Unserialised, a create could answer 201 for a volume the reap then removes, leaving its task a `reaped` row |
| Task A's `DELETE /volumes/foo` gets 204, then its `removed_by_task` write fails or the process dies; task B then creates `foo` | A's row `reaped` (`superseded`), B's row `created` | B's volume | B's 201 carries B's labels, so A's conflict-arm row is superseded and B's inserted. A pass that read A's row earlier re-reads it under the lock, finds it `reaped` and stops (`stale`) before any inspect |
| A pass read A's `created` row before B's create | A's row `reaped` | B's volume untouched | The pass re-reads the row under the name lock. If B's create ran first, it superseded A's row, so the re-read finds it `reaped` and the pass stops (`stale`). If the pass runs first, its inspect 404s, the row transitions and nothing is removed by name. A removal outside Cogmo between the inspect and the remove is outside the lock: the remove then gets a 404, counted as removed |
| An owned volume row's name holds a volume with other labels | `created` | another task's volume, untouched | Requests naming it get `not_found`. The row counts toward the cap until `reapVolume` supersedes it at its TTL or the cascade |
| A task resumed on a new instance recreates a name whose old object still exists | the old row, unchanged | the old volume, untouched | The 201 returns the old volume, labelled with the dead instance: `other_instance`, answered `unavailable`. The orphan pass or reconcile then removes the dead instance's volume and transitions its row (`dead_instance` or `crash_reconcile`), and the client's retry creates a fresh volume and inserts with no conflict |
| A run is in flight across a deploy, leaving a dead instance's `created` row whose object is gone | `created` | none | The row is not owned on the new instance, so it does not count toward the task's caps there. The TTL pass reads only its own instance's rows, and the orphan pass and reconcile start from daemon objects, so none reaches it. It stays until the task's cascade, keyed on `root_task_id`, reaps it (a network no longer there by its id moves to `gone` with no `DELETE`; a volume's inspect 404s and transitions with nothing removed), or a create of the same volume name supersedes it |
| Teardown, or another create, races a network or volume create | as for containers | object | Admission, the cap race and teardown's wait are the container create's (Caps and cost; Teardown order), and so is the 60-second deadline, which the row insert is raced against. A create cut off before the 201 leaves a rowless object for the orphan pass; one cut off after it has its network removed, as a container is. A volume create cut off after its 201 is answered `daemon_failed`, and its admission, with a named create's lock, lasts until the insert settles and its discard (Proxy Design → Child containers). A named create's volume is not removed: one it newly made stays rowless and labelled for the orphan pass unless its insert commits later, which leaves a correct row (an exempt re-create keeps its row). An unnamed create's volume is discarded |
| Network 201, insert fails | none | network, then removed | `record_failed`. If the remove fails, the orphan pass removes the network once the grace window has passed |
| Volume 201 with this task's label, insert fails | none | volume | `record_failed`. A named create's volume is not removed: the orphan pass removes the rowless volume once the grace window has passed; while a container mounts it, the daemon refuses with 409 and the pass retries on a later tick. An unnamed create's volume is discarded (Proxy Design → Child containers) |
| A create's 201 cannot be read or never arrives | none | object, labelled with this instance from the request | `daemon_failed`. The rowless network or volume is the orphan pass's once the grace window has passed. A volume create of an existing name made nothing, and its volume is untouched |
| The insert commits but its acknowledgement is lost | `created`; an unnamed volume's `reaped` | network removed; named volume kept; unnamed volume removed | The transactor surfaces an error, answered `record_failed`. A network is then removed, leaving a `created` row over nothing, which the next ownership inspect or `DELETE` of its id, the at-cap reconcile, or the TTL pass's or the cascade's lookup by id, moves to `gone`. A named create's volume is not removed, so its row stands and is correct; the client's retry gets `existing`. An unnamed create's volume is discarded (Proxy Design → Child containers), and the committed row it re-reads moves to `reaped` |
| A create is cut off after its 201 while its insert is in flight, and the insert commits late | `created`; an unnamed volume's `reaped` | network removed; named volume kept; unnamed volume removed | A network's late row has lost its object to the background removal: the next ownership inspect or `DELETE` of its id, the at-cap reconcile, or the TTL pass's or the cascade's lookup by id, moves it to `gone`. A network whose removal the daemon refused (its 403) keeps its late row `created` over a live network: the task owns it, and it counts toward the cap until the task's `DELETE`, the TTL pass or the cascade removes it. The row shields the network from the orphan pass only while its instance is live. A named create's volume is not removed, so its late row stands and is correct; after the cascade listed the task's rows it stands until the TTL pass (Residuals). An unnamed create's volume is discarded once the insert settles (Proxy Design → Child containers), and its late row moves to `reaped` |
| Process dies between the 201 and the insert | none | object, labelled with the dying instance | The next boot's reconcile removes it, or the orphan pass once that instance's row is closed |
| A network `DELETE` passes its 30-second deadline | `created`, or `reaped` when the status arrived before the body stalled | network removed or not | `daemon_failed`. A status that arrived moves the row as it would have (204 or 404); with none, nothing is written, and if the daemon removed the network after all, the row stands over nothing until the next ownership inspect of its id, the at-cap reconcile, the TTL pass or the cascade moves it to `gone`; if not, the network is still the task's |
| The daemon refuses a remove as in use (a network's 403 for active endpoints, a volume's 409) | `created` | object | `in_use`: nothing transitions, and the pass retries next tick. Containers go first (above), so endpoints and mounts are normally gone by then |
| Crash between the remove and the transition, or a failed transition | `created` | gone | Residual. On a live instance, its TTL pass or the task's cascade reaches the row again: `reapNetwork` finds no network by the id and moves it to `gone`, and `reapVolume`'s inspect 404s and it transitions under that pass's reason; a proxy `DELETE` or ownership inspect of the row's id, or the at-cap reconcile for a network, moves it to `gone` first. A crashed instance's row is reached by none of them: the TTL pass reads only its own instance's rows, and the orphan pass and reconcile start from daemon listings, which no longer hold the object. Its row stays `created` until a create of the same volume name supersedes it or the task's cascade runs again; a stale network row holds nothing. A sweep of `created` rows whose instance is closed is tracked in `todo.md` |
| Two passes, or a pass and the proxy's `DELETE`, race | `reaped` once | removed once | The second transition is `stale` |
| A proxy volume `DELETE` reaches the daemon and is cut off at 30 seconds, or by the task's abort, before its answer | `created` | removed, or not | The `DELETE` is answered 502 and writes nothing, and its name's lock is released. A remove the daemon finishes late leaves a `created` row over nothing until the next ownership inspect or `DELETE` of the name moves it to `gone`, or the TTL pass or the cascade reaps it |
| A reaped volume's name is created again | a new `created` row | volume | The partial index admits it. The old row stays `reaped` |
| A process on the old build runs after the migration | its rows | its objects | The old build inserts no network or volume rows, and its TTL pass reads only its own instance's rows, so its unconditional update, which the CHECK would now fail, finds none |

### Crash Recovery `[confirmed]`

At boot, `reconcileCrashedInstances` runs in the background:

1. Bootstrap inserts this run's `cogmo_instances` row.
2. It lists the containers labelled `cogmo.managed=true`. Each one labelled with another open instance row in this database is killed and removed, and its row, if it has one, moves to `reaped` (`crash_reconcile`).
3. It closes those instance rows, so the orphan pass retries anything reconcile could not kill. `[proposed]` It removes each closed instance's egress socket directory, `${SANDBOX_PROXY_SOCKET_DIR}/egress/<instanceId>/`, and the orphan pass removes any it finds for a closed instance ([skills.md → Session socket](skills.md#session-socket)). A container from a gracefully stopped instance, whose row is already closed, is left to the orphan pass.

Reconcile also lists `cogmo.managed` networks and volumes, removes each labelled with another open instance, and moves its `created` row, if it has one, to `reaped` (`crash_reconcile`) (Network and volume state machine). The proxy runs in the same process, so a proxy crash is a process crash and this pass covers it. An extracted proxy (Deployment Topology) would have to rebuild its socket map from the live depth-0 rows.

### Networks, Volumes, Images `[confirmed]`

**Networks and volumes** `[confirmed]`: the proxy records the networks and volumes a task creates, and the task's `root_task_id` cascade reaps them (Network and volume state machine). The common case is a `docker compose` that brings up services and a network, all reaped together when the task ends.

**Images:** shared across tasks, not reaped per task. Pulls are forwarded with no registry allowlist. `[proposed]` A separate GC job keyed on disk budget would prune dangling and untagged images and evict by LRU with a maximum age, every N minutes or when disk passes a threshold.

#### Cache volume scoping

Package-manager caches are scoped by **integrity story**, not by a blanket per-repo rule. Three classes:

| Cache | Scope | Volume naming | Rationale |
|-|-|-|-|
| npm store (`~/.npm/_cacache`), cargo registry (`~/.cargo/registry`), go modules (`~/go/pkg/mod`) | **Global** | `cogmo-cache-<kind>` | Ecosystem enforces integrity on read — SHA-512 from lockfile (npm), `go.sum` (go), `Cargo.lock` (cargo). A forged artifact fails the check and is re-downloaded. Sharing recovers hundreds of MB and speeds cold starts with no added attack surface beyond the sandbox boundary itself. |
| pip wheels (`~/.cache/pip`) | **Per-repo** | `cogmo-cache-<repo-id>-pip` | `requirements.txt` rarely pins hashes by default; pip won't verify wheel content unless `--require-hashes` is used. A compromised task could plant a wheel that a later task installs without verification. Per-repo contains the blast radius. |
| Build caches — Go build (`~/.cache/go-build`), Rust `target/`, Bazel output | **Per-repo** | `cogmo-cache-<repo-id>-<kind>` | No ecosystem integrity — output is content-addressed on inputs but unsigned. Sandbox-escape-to-cache-poison is a live threat class (Bazel RBE and Nix treat it seriously). Also: cross-repo hit rate is near zero because hash keys encode project-specific inputs. Nothing to gain from sharing, real risk from sharing. |
| Installed trees — `node_modules`, `.venv`, Rust `target/debug/` | **Never cached cross-task** | — | Per-project by nature; live inside the worktree. |

Global caches get an additional GC pass in the same disk-budget job as images — LRU eviction when disk > threshold. Per-repo caches live for the lifetime of the `coding_repos` row; removed when the repo is deregistered.

The attack surface this leaves is: a sandbox escape that reaches a shared cache volume. The download caches with integrity checks harmlessly reject the forgery. The remaining exposure (pip, build caches) is kept per-repo so a compromised task on repo A can't affect repo B even if the sandbox falls.

### Resource Accounting `[proposed]`

Per root task: cumulative CPU-seconds, memory-seconds, disk bytes written, network bytes. Polled from Docker stats API, aggregated across all containers sharing a `root_task_id`, written to `coding_tasks.resource_usage`. Accounting is observational — the numbers exist for budget reporting and post-hoc analysis, not for live enforcement (the cgroup parent below does the enforcement).

#### Hierarchical enforcement via cgroup parent `[confirmed]` (slice naming + assignment) / `[proposed]` (aggregate-budget enforcement)

Siblings in our topology are separate cgroups under the host root by default, so "children sum ≤ parent" is not automatic the way it is in nested-dockerd setups. We fix this by attaching every container in a root task to a shared cgroup parent — the kernel then hierarchically enforces the task's total budget regardless of how many children spawn or what each one requests.

**In place:** the slice naming + assignment infrastructure. Every container in a task tree (depth-0 task container + every proxy-created child) lands in the same systemd slice (`cogmo-task-<dashless-uuid>.slice`). Docker creates the slice on demand the first time a container references it; systemd auto-cleans the empty slice once all containers in it are removed. Per-leaf limits via Docker's `NanoCpus` / `Memory` / `PidsLimit` already cap the task container directly.

**Deferred:** aggregate-budget enforcement at the slice level. Setting CPU/memory/pids limits at the slice itself requires either Cogmo running as root (security regression) or systemd `Delegate=yes` on Cogmo's own unit + writing to `/sys/fs/cgroup/.../cpu.max` directly. The slice name is plumbed end-to-end so wiring delegated-slice limits later is a small follow-up. Trigger: when the spawn-many-children case becomes routine and a single child can steal the whole task budget.

Outcome of the deferred enforcement: the task's total budget would be a hard ceiling enforced by the kernel. Individual child limits become advisory — a child asking for 4 CPU when the task has 4 still works, it just competes with siblings via normal fair-share scheduling. No policy code in the proxy, no sum-of-sibling bookkeeping, no admission race conditions.

Matches how Kubernetes pod-level cgroups enforce pod resource limits under the hood. Requires cgroup v2 with the systemd driver ([Local-Docker Backend](#local-docker-backend)).

**Deployment target:** Linux + systemd. Cgroupfs fallback for non-systemd hosts is out of scope; document linux-with-systemd as the supported config.

### Deployment Topology `[proposed]`

**Single image, two subcommands.** `cogmo serve` runs the main orchestrator; `cogmo sandbox-proxy` runs the socket proxy. Same binary, same codebase, no duplicate artifacts. Both subcommands apply only when the local-Docker backend is selected.

#### In-process proxy

Default shipping configuration. `cogmo serve` boots the proxy as a module on its own event loop — no IPC, no separate service. Crashes in either part bring down the other, acceptable at personal scale because Cogmo restarts are rare and Inngest's durable resume handles task-state recovery across the outage window.

#### Extracted sidecar

Two processes sharing the image:

- `cogmo serve` — main orchestrator. No docker daemon access.
- `cogmo sandbox-proxy` — socket proxy. Holds the daemon socket. Owns the proxy-socket directory (`${SANDBOX_PROXY_SOCKET_DIR}`).

Industry-standard separation (every reference proxy runs this way — see Reference Implementations below). Extracted when an in-process crash first disrupts a live task. `[proposed]` The volume name lock (Network and volume state machine) is in memory, shared by the proxy and the reaper in one process, so an extracted proxy needs a lock both processes take.

#### Control plane — tRPC

Main ↔ proxy communicate via a tRPC router in `src/sandbox/clients/local-docker/rpc/router.ts`. The router is the local-Docker supervisor projected over the wire — same shape, same domain schemas, just network-accessible. Zod procedures make it drift-proof via TS inference on both sides.

```ts
// abbreviated
export const sandboxRouter = t.router({
  createTaskContainer: t.procedure
    .input(TaskContainerSpecSchema)
    .output(TaskContainerHandleSchema)
    .mutation(({ input }) => supervisor.createTaskContainer(input)),
  stopTask: t.procedure
    .input(z.object({ taskId: z.string() }))
    .mutation(({ input }) => supervisor.stopTask(input.taskId)),
  listContainersForTask: t.procedure
    .input(z.object({ taskId: z.string() }))
    .output(z.array(ContainerRowSchema))
    .query(({ input }) => store.listContainersForTask(input.taskId)),
});
export type SandboxRouter = typeof sandboxRouter;
```

All `containers` / `networks` / `volumes` *state* continues to flow through PostgreSQL; the router is for lifecycle operations that need a synchronous ack.

#### Transport — deployer's choice

Configured via environment:

| `SANDBOX_PROXY_LISTEN` | Use case | Auth |
|-|-|-|
| `unix:///var/lib/cogmo/sandbox.sock` | Single host, systemd or Compose with shared bind-mount (default) | Filesystem perms |
| `tcp://127.0.0.1:<port>` | Single host, no shared filesystem | Loopback-only, implicit trust |
| `tcp://<bind>:<port>` | Split hosts (proxy colocated with docker daemon, main elsewhere) | Deployer supplies mTLS or an authenticating reverse proxy; Cogmo does not mint credentials |

tRPC's HTTP client accepts a custom `fetch`, so the Unix-socket case is wired via undici's `Agent({ socketPath })`. No code difference between transports beyond the URL.

## Daytona Removal

### Decision `[confirmed]`

Local-Docker is the only sandbox backend, and the Daytona backend is decided for removal. Until the [slices](#slices-proposed) land, the backend stays in the tree and `SANDBOX_BACKEND=daytona` is accepted. Nothing new is built on it, and a `[proposed]` design's Daytona branch, such as skills.md's `per-sandbox` verify path, is not implemented.

- **It covers part of the workload.** Daytona runs coding delegation and register's check sessions. The skills container tier can't start there: the PTY exec holds stdin until it ends ([skills.md → Warm pool](skills.md#warm-pool-confirmed)). Register's test suite never runs there, since `noNetworkSessions` is false ([skills.md → Register-time tests](skills.md#register-time-tests-confirmed-except-where-marked)), and no session reads the dependencies another populated ([skills.md → Cache layout](skills.md#cache-layout)).
- **The isolation work covers Local-Docker.** The proxy's authorization boundary, the cgroup parent, the reaper and the lineage tables don't run on Daytona ([Out of scope for this backend](#out-of-scope-for-this-backend)), and a container a task starts inside a sandbox is invisible to Cogmo's audit.
- **A task loses its state between stages.** Verify and every pre-submit fix pass create a fresh sandbox and clone the repo at full depth; execute reuses the plan's sandbox only while Daytona still holds it. A sandbox has no home volume and no dependency cache, so each clone reinstalls the repo's dependencies, and work moves between stages through GitHub. Local-Docker keeps one host worktree and one home volume per task. A cold snapshot build after a devbase bump takes 5–15 minutes ([Snapshot prewarm](#snapshot-prewarm-confirmed)).
- **It carries debt.** About 1.8k lines under `src/sandbox/daytona/` and a 1.1k-line replay mock. `@daytona/sdk` 2.x has no per-client `apiUrl`, so Dependabot holds the SDK on 0.x, and the SDK is the only parent of `tar`, held on 7 with advisories fixed only in 8.
- **It doesn't fit.** Cogmo is a single-user, self-hosted agent, and Daytona Cloud holds the repo's code, the GitHub PAT and the signing key. Running untrusted work off the core host is the [worker split](#worker-split-proposed)'s job, and it keeps the proxy.

| Alternative | Why not |
|-|-|
| Keep Daytona for coding only, best effort | The SDK and `tar` debt stay, and Daytona retiring its v0 API forces the 2.x migration. |
| Fix it in place: one sandbox per task, stopped and started between stages, and a shallow clone | It narrows the latency gap. Dependency caches still can't be shared across tasks, since Daytona Volumes are mountpoint-s3 FUSE with no hardlinks, and the coverage and isolation gaps stay. |
| Another managed provider (E2B, Fly Machines, Modal) | The same class of gaps: isolation the provider owns, no host mount, credentials on a third party. |

### What stays `[proposed]`

A flag, field or variant with one value left is deleted. Neither later consumer needs one kept: a connector task runs through the `ConnectorJobs` port with its own `connector` assignment and never reaches `SandboxClient` ([connectors.md → Coding on a connector](connectors.md#coding-on-a-connector-proposed)), and the [worker split](#worker-split-proposed) moves the whole local backend, bind mount included, to the worker.

| Abstraction | After the removal | Why |
|-|-|-|
| `SandboxClient` / `SandboxSession` | Stay; the `TState` type parameter goes | Coding, the skills runner, register's sessions and the deps reaper depend on the interface and fake it in tests, and boot wraps it for lazy construction. |
| `resume(state)`, `tryResumeByTaskId`, `deleteByTaskId` | Stay. From slice 2, `resume` parses its argument with `LocalDockerSessionStateSchema` and rejects any other shape before a Docker call | A session handle can't cross a step boundary, so each invocation re-attaches from the memoized state; execute finds the plan's container by task id; every teardown reaps by task id. A run in flight can replay a Daytona state ([Failure modes](#failure-modes-proposed)). |
| `SandboxSessionState` | One shape, keeping `type: "local-docker"`; `isLocalDockerSessionState` goes, and plan and execute parse `create-container`'s result as that shape as the step returns, so a Daytona memo fails before `persist-sandbox-created` and `persist-container-id`, as `resume` would reject it | Runs in flight hold the shape in memoized step results. |
| `serializeState` / `deserializeState` | Deleted | No production caller: the state lives in step results, never in a column. |
| `backendId` | Deleted; execute writes the literal `"local-docker"` to `coding_tasks.resource_usage.sandbox.backend` | One value. |
| `workingTreeTransport` | Deleted; coding always allocates a host-path worktree | One value, `bind-mount`. |
| `depsCacheSharing` | Deleted; the runner always mounts the shared venv volume it is given | One value, `shared-volume`. |
| `noNetworkSessions` | Deleted; every session can state `network: "none"` | One value, `true`. |
| `siblingContainers` | Deleted; a coding session always sets `TESTCONTAINERS_RYUK_DISABLED` | One value, `host-proxy`, and one reader. |
| `hostBindMount`, `customImage`, `volumes` | Deleted, and `SandboxCapabilities` with them | Nothing reads them. |
| `WorktreeSpec` | `{ hostPath }`, without a discriminant | One variant. |
| `SessionSpec.homeVolume`, `depsCacheVolume`, `network`, `dockerSocket` | Stay | Each still differs by caller. |
| `ensureImagePresent`'s `resourceLimits` parameter, `ResourceLimits.disk_bytes` | Deleted | Only a Daytona snapshot bakes limits, and Local-Docker sets no disk quota. |
| The exec lifecycle's `awaiting_stdin` state and `buffersStdin` | Deleted | Only the Daytona PTY needs the caller's whole stdin before it starts. |
| `timeoutMs` / `idleTimeoutMs` | Stay | Local-Docker's hijacked attach socket can stall a stream the same way. |
| The skills mirror's boot reconcile (`reconcileSkillsMirrorAtBoot`) | Deleted; the 10-minute tick and register's push stay | Its reason is a `git-remote` task branching from the remote's `main`. A Local-Docker task clones the local repo, so it branches from local `main`; the remote stays the PR base, which the tick keeps current. |

### Inventory `[proposed]`

Paths are under `apps/server/` unless they name the repo root. `knip.jsonc`, `progress.md` and `ci.yml` name nothing of Daytona's. `changelog.d/` and `design/reviews/` are history and stay. Each slice also moves every caller off what it deletes and deletes or rewrites that code's tests, keeping the coverage of what stays; the rows list a test only where it needs a decision. Each slice rewords the comments, test names, stub strings and todo entries that name what it deletes, wherever the rows below don't list them; slice 5's grep gate catches any left in the paths it scans.

| Slice | Code and config | Docs |
|-|-|-|
| 1 | `src/test/skill-authoring.integration.test.ts`, `test/fixtures/daytona/skill-authoring.json`, `test/fixtures/skill-authoring-history.bundle`; the suite's entry in `.github/workflows/sysbox-e2e.yml`'s test list and path filters; `withArgDefaults` in `src/test/bake.ts` and its tests, if the suite was its last caller | design/testing.md → Skill-Authoring Integration; coding-delegation.md's sentence on the suite replaying the record run's git history |
| 2 | **Backend:** `src/sandbox/daytona/`; the `daytona` arms of `sandbox/factory.ts` and `boot/sandbox.ts` (`selectSandboxBackend`, `daytona_key_absent`, `bootstrapDaytona`, the `cogmo skills` client), with their cases in `sandbox/factory.test.ts` and `boot/sandbox.test.ts`; `boot/sandbox-image-warm.ts` and its test, which only `bootstrapDaytona` calls; `DaytonaSessionStateSchema`; `sandboxClientOverride` in `boot/stages.ts` if no test still passes it. **New:** the drain probe and `resume`'s state parse ([Operator upgrade](#operator-upgrade-proposed)). **Env:** `SANDBOX_BACKEND=daytona` (refused), `DAYTONA_API_URL`, `DAYTONA_ORGANIZATION_ID` (`src/env.ts`); `COGMO_DAYTONA_API_KEY` and its `_FILE` (`setup/env.ts`); in `.env.example`, the recording-only `DAYTONA_API_KEY` with its URL and organization lines. **Setup:** `setup/wizard/daytona.ts` and its step in `wizard.ts`, `validateDaytonaApiKey` in `setup/validate.ts`, the key's handling in `setup/non-interactive.ts`, and each one's tests. **Tests:** `src/test/daytona-mock.ts` and `daytona-sandbox-fake.ts` with their `.test.ts` files, `daytona-snapshot-pipeline-fake.ts`, `daytona-conformance.integration.test.ts`, `bootstrap-daytona.integration.test.ts`, `agent/coding/claude-cli-daytona.integration.test.ts`, the fake-Daytona arm of `verify-orchestrator.integration.test.ts`, `agent/coding/orchestrator-git-remote.test.ts`, whose sessions carry the deleted Daytona state, `test/fixtures/daytona/`, its `.gitattributes` line, the async-iterator stubs in `test/factories.ts` if nothing else uses them; comments that cite the deleted files (`pipeline.mcp.integration.test.ts`, `venice-mock.ts`, `xai-grok.integration.test.ts`). **Comments:** `env.ts` (the pool and deps-volume variables), `boot/limits.ts`, `boot/skills.ts`, `skills/worker-sysbox/host.ts`, `sandbox/askpass.ts`, `agent/coding/presubmit-hand-back.ts`, and `agent/coding/jsonl.test.ts`'s fixture provenance. **Dependencies:** `@daytona/sdk`; its ignore in `.github/dependabot.yml`; in `pnpm-workspace.yaml` the `tar` floor and release-age exclude, the `follow-redirects` floor (axios arrives only through the SDK) and the `engine.io-client` note on the `ws` floor. The `ws` floor itself is decided by regenerating the lockfile without it: it goes if every `ws` then resolves to 8.23.0 or later. | sandbox.md (Purpose, Discriminated options and state, the capability matrix, Backend selection, Daytona Backend but its Orphan branch cleanup, Module Structure, Reference Implementations, this section cut to what remains); decisions.md; deploy.md (the sandbox variables, the wizard's checks, the upgrade and rollback steps); README.md and design/setup.md (the wizard step and its variables); AGENTS.md (module table); `.agents/rules/testing.md` and `.agents/skills/dependency-sweep/SKILL.md` (the record/replay mocks); design/testing.md (the wedge reference test); design/infrastructure.md (snapshot warming); design/architecture.md (the Sandbox row) |
| 3 | `agent/coding/git-as-transport.ts` and its test; the steps and arms under [Steps removed](#steps-removed) with their helpers (`pushExecuteChanges`, `fetchBackFeatureBranch`, `buildWorktreeSpec`'s `git-remote` arm, `checkoutFeatureBranchStep`, `checkoutFixBaseStep`, `runCheckoutFixBase`); `setTaskWorktreeAssignment` narrowed to the host-path variant, with `auto-register-skill.test.ts`'s `git-remote` fixtures moved to host-path and `verify-orchestrator.replay.test.ts`'s `daytona 503` stub renamed; the `git-remote` comments in `orchestrator.ts`; `daytonaRemoteBare` in `skills/authoring-bootstrap.test.ts`. **Inngest:** `cleanup-run-branch.ts` (`coding-cleanup-run-branch`) and `cleanup-orphan-run-branches.ts` (`coding-orphan-run-branch-sweep-cron`, `coding-orphan-run-branch-sweep-repo`) with their tests, the `coding/run-branch-sweep/repo` event, and the three registrations in `boot/coding.ts`, and their Temporal ports where Temporal's slice 2 made them (packaging D); the store's `getTasksByIds`, once `db/migration-0080.test.ts` reads its rows through `getTask`. **Skills mirror:** `reconcileSkillsMirrorAtBoot` (`boot/skills.ts`), `reconcileMirrorAtBoot` (`skills/mirror-reconcile.ts`), their tests in `index.test.ts` and `mirror-reconcile.test.ts` (the tick's stay), and the `git-remote` rationale in `skills/configure-remote.ts`, `skills/deploy/register.ts` and `skills/repo.ts`. | coding-delegation.md (the assignment column, failure reasons, Run-branch cleanup and Failed-run branch retention, the resume procedure, the flow and step tables, exec timeouts, the fix pass's sandbox, credential delivery); sandbox.md → Working-tree transport and Daytona Backend's Orphan branch cleanup; skills.md → Repo location (the mirror's rationale and its boot reconcile's failure row) and the toolchain commit's crash row that ends "its reconcile pushes it", which the tick does; design/scheduling.md and design/architecture.md, which cite the sweep and the cleanup subscriber as examples; orchestration-temporal.md (the rows naming the three functions); todo.md's entries that cite the run branch (the cancelled worktree's salvage, `cogmo coding list`) |
| 4 | `skills/runner.ts` (the `per-sandbox` volume skip, the schema import's fallback) with its `per-sandbox` case in `runner.test.ts` and the `noNetworkSessions: false` import case in `runner.register.test.ts`, `skills/deps-reaper-function.ts`, `skills/worker-sysbox/check-session.ts` and `test-session.ts` with the latter's `offline: false` case and its no-network rejection (the shared-venv rejection stays), `skills/skill-tests.ts` (`offline`), the `no_offline_session` writer in `skills/deploy/check-register-tests.ts` with its cases in `check-register-tests.test.ts` and `runner.register.test.ts` (`types.test.ts` keeps the value's round-trip) | skills.md: Warm pool, the verify stage's Per backend paragraph and its `per-sandbox` branches (`check_findings`), Register's sessions and tests, Cache layout, the deps-volume notes; deploy.md's pool and deps-volume rows; todo.md's S5 and S7 entries |
| 5 | `sandbox/index.ts`, `supervisor.ts`, `exec-state.ts`, `exec-run.ts`, `types.ts` and their callers, per [What stays](#what-stays-proposed) | sandbox.md → Backend Architecture |

#### Steps removed

Slice 3 removes these steps, by the function that plans them. Verify's `provision-askpass` stays: verify pushes on both transports.

| Function | Steps and arms removed |
|-|-|
| `coding-task-start` (plan) | the `git-remote` arm of `allocate-worktree` with its `base_missing` outcome; the identity half of `check-credentials`; `provision-askpass`; `checkout-feature-branch` |
| `coding-task-execute` | `check-credentials` when `try-resume` finds the sandbox, where the identity is all it checks, and its identity half otherwise; `provision-askpass`; `checkout-feature-branch`, after `try-resume` misses and on a fix pass; `commit-and-push-execute-changes` |
| `coding-task-verify` | `checkout-feature-branch`; `fetch-feature-branch` |

### Stored shapes `[proposed]`

Slices 2–5 migrate nothing and write to no existing row: the previous version, where a refused start sends the operator to finish the drain and where a rollback lands, needs every row as it is, and the drain needs the stored key.

| Shape | Where | Decision |
|-|-|-|
| `{ type: "git-remote", branch, baseSha? }` | `coding_tasks.worktree_assignment` | The variant stays in `WorktreeAssignmentSchema`, since `jsonbZod` parses reads and writes with one schema and terminal rows must keep parsing. Slice 3 narrows `setTaskWorktreeAssignment` to the host-path variant; from slice 2 its `git-remote` caller is unreachable, since the only client advertises `bind-mount`. Three readers keep an arm for it: teardown returns `no_host_worktree`, and `buildWorktreeSpec` and `allocate-worktree` throw on it as an invariant. |
| `{ type: "daytona", taskId, sandboxId }` | No column. Only the memoized `create-container` and `try-resume` results of runs in flight | The variant is deleted, and `resume` rejects the shape. |
| `sandbox.backend: "daytona"` | `coding_tasks.resource_usage` | Kept: the field is a free string. |
| `not_run: no_offline_session` | a skill deploy's `tests` record (`SkillTestsRecordSchema`) | The enum value stays so stored rows parse, as `wasm_tier_held` does; its writer goes. `no_shared_venv` keeps its writer, for a runner wired without a deps volume. |
| `daytona_api_key` | `secrets` | Stays, where the previous version finds it after a refused start; the sandbox stops reading it. A provider named `daytona` stores its key under the same name and reads it through its own reference, so the removal deletes nothing by that name (todo.md → Namespace provider secrets). |
| `cogmo/run/<task-id>` branches | each coding repo's remote | Until slice 3, on a deployment with a coding sandbox, the weekly sweep still deletes a terminal task's branch 7 days after its approval, or after its creation when it was never approved. With no sandbox, boot registers no coding function and the sweep doesn't run; there, and after slice 3, what remains is the operator's to delete. |

The unit is the `coding_tasks` row, keyed on its id. Its states, transitions and failure reasons are unchanged ([coding-delegation.md → Task lifecycle](coding-delegation.md#task-lifecycle-confirmed)).

### Operator upgrade `[proposed]`

The upgrade is refuse-and-drain: the build that removes the backend starts only on a deployment with no Daytona work left. Slice 2 adds two refusals. Both precede migrations and every other boot write, so a refused start leaves the database and the skills repo as the previous version left them, and that version starts again. Neither falls back to Local-Docker.

- **`SANDBOX_BACKEND=daytona`** is refused at env validation, before a database connection, in `serve` and in each command that loads the environment. The message names the valid configurations: `SANDBOX_BACKEND=local-docker` with a `SANDBOX_RUNTIME` the build accepts, or `SANDBOX_RUNTIME` unset to run without a sandbox.
- **A non-terminal `coding_tasks` row with a `git-remote` assignment** is refused by a bootstrap probe on `Database`, as `checkUuidv7` is one. It runs under the bootstrap lock ahead of `migratePerFile` at each of that function's callers (`prepareDataLayer`, `migrateAndSeed`, `scripts/migrate.ts`, which validates no env). It checks that `coding_tasks` exists and passes when it doesn't. Its query reads only `status` and `worktree_assignment->>'type'`, and names the terminal statuses in its own text, so it depends on no enum value a later migration adds. The message lists the task ids and says to start the previous version, finish or cancel them there, and wait for their runs to end.

Stopping the previous version's process is the admission fence; the drain needs no other. Only that process writes a `git-remote` assignment, and `allocate-worktree` persists it inside its step, ahead of its push and of every other transport-specific step. Once the process has stopped, a task the probe passes is terminal, holds no assignment, or holds a host-path one, which only a process on Local-Docker writes and whose runs the new build continues as any upgrade does. The one transport-specific result a task with no assignment can have memoized is plan's `check-credentials` verdict, which on `git-remote` also covers the GitHub identity. An event or a run Inngest still holds belongs to one of those rows and runs on the new build as [Failure modes](#failure-modes-proposed) gives for it. Admission stays open until step 4, so step 4 checks Inngest again once the process has stopped: a run started after step 2 shows there, running or ended, and sends the operator back to step 1.

Slice 2 adds these steps to deploy.md:

1. On the last version that has the backend, let every coding task finish, or cancel it with `cogmo coding cancel <task-id>`.
2. Wait until Inngest shows no run of `coding-task-start`, `coding-task-execute` or `coding-task-verify`: a cancel ends the row, and its run goes on to its next transition. Skill checks, at registration or approval and from any path, memoize no session, so the drain doesn't wait for them: one the stop interrupts leaves only its Daytona sandbox, which step 7 covers.
3. Fetch any work worth keeping from failed and cancelled tasks' `cogmo/run/<task-id>` branches. A `git-remote` task has no host worktree, and its run deletes its Daytona sandbox as the task ends, so what it never pushed goes with it, as on any build: let a task whose unpushed work matters finish rather than cancel it.
4. Stop the process, and run no command of the previous version's `cogmo` CLI after it, since a command builds its own sandbox client. Then check Inngest again as in step 2. A run of those functions that started after step 2, still running or ended, means a task was admitted late: start the previous version and repeat from step 1.
5. Set up the Local-Docker backend (deploy.md → Sandbox backend), or leave `SANDBOX_RUNTIME` unset. Remove `SANDBOX_BACKEND=daytona`, `DAYTONA_API_URL`, `DAYTONA_ORGANIZATION_ID` and `COGMO_DAYTONA_API_KEY`.
6. Upgrade. A refused start names the tasks still open, such as one delegated after step 1: start the previous version with its configuration, and repeat from step 1 for them.
7. Once the new version has started, clean up at Daytona. A task cancelled while parked at `awaiting_approval` keeps its plan sandbox, since no run owns the task to reclaim it; look in any surviving sandbox for work worth keeping before deleting it. In an organization only this deployment uses, delete every sandbox labelled `cogmo.task` and every `cogmo-*` snapshot. In a shared one, delete the sandboxes whose `cogmo.task` is one of this deployment's task ids, and leave the snapshots and any other sandbox to the organization's owner: a snapshot records no deployment, and a register session labels its sandbox with a random id. Last, revoke the Daytona API key there unless another deployment uses it.

A rollback runs the previous version on Local-Docker. Restoring `SANDBOX_BACKEND=daytona` is not a supported rollback: a task admitted on Local-Docker holds a host-path assignment whose work no `cogmo/run/<task-id>` branch carries, and the previous version has no probe to refuse it. If the same release drops a column the previous version maps, as the sysbox removal drops `allow_privileged_runc`, a rollback after a successful start also needs the database restored from before the upgrade.

### Failure modes `[proposed]`

A claim or an advance is a conditional UPDATE inside a step, so a run that passed one before the upgrade replays its memoized `transitioned` and carries on as the task's owner. The drain, not the row's status, is what keeps such runs off the new build. All three orchestrators set `retries: 0`, so a step that throws fails its run at once.

| Crash point or condition | State it leaves | Why that's safe, or which residual it is |
|-|-|-|
| Start with `SANDBOX_BACKEND=daytona`, or with a non-terminal `git-remote` task | The process exits ahead of migrations and every boot write | The previous version starts on the same database with its key and finishes the drain. |
| A `queued` task on the new build with Local-Docker | It runs as a Local-Docker task | Its run memoizes nothing ahead of its claim. |
| A `planning` task with no assignment: its run stopped ahead of `allocate-worktree`'s write | It runs as a Local-Docker task | The memo holds the claim and at most a `present` verdict from `check-credentials`. On `git-remote` that verdict covered the Claude token and the GitHub identity; the Local-Docker graph plans the same step and reads it as the token check, then allocates a host-path worktree. **Residual:** a `missing` verdict, memoized before its failure step ran, ends the task `credentials_unavailable` on either build, on the new one even when only the identity was missing; the user delegates again. |
| A task cancelled after its claim and ahead of `allocate-worktree`, its run still in flight at the upgrade | `cancelled`; with a host-path assignment once allocation runs | A replayed `missing` verdict ends the run before allocation. **Residual** after a `present` one: the replayed claim carries on, and the run allocates a worktree, creates a container and starts the planning CLI after the cancel, where a Cancel during `plan-cli` finds them already started ([coding-delegation.md → Task lifecycle](coding-delegation.md#task-lifecycle-confirmed)). It then reclaims them as that Cancel does: `set-status-plan-ready` reads `left` when the CLI returns a plan, and `transition-failed` writes only to a non-terminal row when it errs or returns none. |
| The new build runs with `SANDBOX_RUNTIME` unset | No coding function is registered (`boot/coding.ts`) | **Residual:** a `queued` task stays `queued` and a run in flight never resumes, as on any deployment that turns its sandbox off; the operator cancels the task. Wasm-tier skills run. |
| A run still in flight at the upgrade, its task ended (`cancelled`, `failed` or `pr_open`) with a `git-remote` assignment, and step 2 skipped | The row keeps its terminal status | The run replays as owner. A request Inngest had planned for a step the Local-Docker graph doesn't plan ([Steps removed](#steps-removed)) fails the run as `step-not-found`, and `coding-task-reconcile` writes only to a non-terminal row. Otherwise the graph skips those steps, memoized or not, and the next unmemoized step that needs the session fails without creating a Local-Docker container: `resume` rejects a memoized Daytona state before a Docker call, and where `create-container` never ran, `buildWorktreeSpec` rejects the `git-remote` assignment before `sandbox.create`, after an unmemoized `ensure-image-present` may have inspected or pulled the image. The run's catch writes only to a non-terminal row, and teardown returns `no_host_worktree`. **Residual:** a step that needs no session still runs. A skills verify run past a memoized `read-head-sha` runs `presubmit`'s register checks in fresh Local-Docker sessions before its verdict write finds the row ended, as a Cancel during `presubmit` does on any build. An execute run past a memoized `create-container` that still owes `persist-sandbox-created` records `local-docker` as the ended row's `resource_usage` backend, since that step writes the running client's id by task id alone; slice 5 closes this. A run that reclaims its ended task deletes no Daytona sandbox, which step 7 does, yet stamps `sandbox.deleted_at` where the previous version wrote the sandbox block. A verify run past a memoized `transition-pushed` opens its PR and writes `pr_metadata` on the ended row, as a Cancel between `transition-pushed` and `transition-pr-open` does on any build ([coding-delegation.md → Task lifecycle](coding-delegation.md#task-lifecycle-confirmed)). |
| That run's sandbox | Running at Daytona, unreachable from Cogmo | **Residual:** with the keepalive gone, Daytona's auto-stop interval stops it; step 7 deletes it. |
| The previous version's process is still running when the new one starts | Two workers on one Inngest app | Invariant: one `cogmo serve` per database, and step 4 stops the old one. **Residual** if it is broken: the old worker can assign `git-remote` to a task after the new one's probe. A step of that run handed to the new worker is rejected by `resume`, and the run's catch writes the non-terminal row `failed` (`unexpected_error`); a request for a step the new graph doesn't plan fails as `step-not-found`, and `coding-task-reconcile` writes it `failed` (`run_terminated`). |
| Two runs for one task | One claims | The claim's conditional UPDATE admits one run on any build, and the removal changes no transition. |
| Stored rows the new code reads: a terminal task's `git-remote` assignment, `sandbox.backend: "daytona"`, `not_run: no_offline_session` | Unchanged | Each still parses ([Stored shapes](#stored-shapes-proposed)). |
| A `coding-cleanup-run-branch` or sweep run is pending when slice 3 unregisters its function | The run fails; its run branch stays | No row depends on the run. **Residual:** the branch is the operator's to delete. A `coding/run-branch-sweep/repo` event already sent starts nothing. |
| `coding/task/pr-opened` and `coding/task/failed` after slice 3 | Delivered | `coding-auto-register-skill` and `coding-announce-task-failure` still consume them. |
| `DAYTONA_API_URL`, `DAYTONA_ORGANIZATION_ID` or `COGMO_DAYTONA_API_KEY` still set; the `daytona_api_key` row | Ignored by the sandbox | Nothing in the sandbox reads them; a provider named `daytona` keeps reading its key. |
| The operator skips step 7 | The key valid, and sandboxes and snapshots stored, at Daytona | **Residual:** Cogmo can't reach the account. |
| Rollback to the previous version, keeping Local-Docker | It starts as before, as far as this removal goes | Slices 2–5 write nothing to the database or the skills repo; a migration the same release carries for another change is that change's to reverse. |
| `SANDBOX_BACKEND=daytona` restored on the previous version | Unsupported | **Residual:** a task admitted on Local-Docker can't finish on Daytona. A run that memoized a Local-Docker state hands it to Daytona's `resume`, which finds no sandbox id, and a fresh sandbox clones a run branch nothing pushed; either ends the task `failed`. Where `allocate-worktree` runs again and pushes its base, the task plans and parks at `awaiting_approval`, and once approved, execute's push rejects its host-path assignment and the task ends `failed`. Where step 7 revoked the key, a new one entered through `cogmo setup` overwrites the key of a provider named `daytona`, which shares the row. |

### Release packaging `[proposed]`

Releases are cut on demand, and semantic-release takes the version from the titles merged since the last tag, so one merged `!` makes the next dispatch a major. One major is to carry three breaking changes: this removal, the sysbox removal and the move to Temporal. The move has no start date and no single cutover: its slice 1 adds a required server, and its slice 7 takes Inngest's event API from external clients ([orchestration-temporal.md → Migration plan](orchestration-temporal.md#migration-plan-proposed)). Slice 2's title carries this plan's only `!`. Under every option slices 2 and 3 merge before Temporal's slice 5, which ports the coding orchestrators: the drain is defined on Inngest runs alone, and the port carries no `git-remote` step.

| Option | Where the breaks land | Dispatches and image tags | Cost |
|-|-|-|-|
| A. Merge to `main` when ready | Both removals on `main`, ahead of Temporal's slice 2. Each Temporal break lands on `main` with its slice. | The first dispatch after slice 2 is a major holding everything merged since the last tag, fixes included. Later dispatches are its minors and patches. Each Temporal break makes the dispatch after it another major. `latest` follows every release, as it does. | Two majors, or three if Temporal's slices 1 and 7 release apart. |
| B. Merge to `main`; dispatch nothing until Temporal's last breaking slice | All three on `main`; the removals ahead of Temporal's slice 2. | One major at the end. Until then a release comes only from a `2.x` maintenance branch, which needs an entry in `release.config.mjs`, `release.yml`'s `main`-only guard lifted, `publish.yml` kept from moving `latest`, and CI on pushes to `2.x`, since `release.yml` waits for checks on the dispatched commit. | Each fix is cherry-picked to `2.x`, and Temporal's two deploys per slice run on unreleased builds, for a period with no end date. |
| C. Merge to a `next` branch | All three on `next`, the sysbox removal retargeted there; Temporal builds on `next` from its slice 1. | `main` cuts 2.x. `next` cuts prereleases, which need a branch entry in `release.config.mjs`, `release.yml`'s `refs/heads/main` guard widened to `next`, `publish.yml`'s three `latest` tags limited to stable releases, and CI on pushes to `next`. One major when `next` merges into `main` by a merge commit that keeps the breaking commits, since the version comes from the commits on `main`. | The branch takes every `main` change by merge until Temporal ends, and the migration's deploys run prereleases. |
| D. Warn, then delete at the cutover: a boot warning on `SANDBOX_BACKEND=daytona` (`feat(sandbox):`, no `!`) on `main`, and slices 2–5 with the sysbox removal merged just before the Temporal slice chosen as the major, the first of its breaking slices to be released and slice 5 at the latest | If that is Temporal's slice 1, the removals precede its slice 2. If it is later, Temporal's slice 2 ports the three run-branch functions, and slice 3 first retires their Schedule and drains their workflows on both engines, which orchestration-temporal.md doesn't yet specify; D needs that design, including when each engine stops admitting cleanup work, before it can be chosen. Either way slice 7's break is a second major unless dispatches stop until it. | 2.x from `main` until the named slice, then the major. | The SDK hold, the `tar` advisories, the mock and every per-backend branch stay for a period with no end date. Daytona retiring its v0 API forces the removal early. |

Recommended: A, with no release dispatched between the sysbox removal's merge and slice 2's, so both ship in one major. Both removals can land now and Temporal isn't scheduled; B and C buy one version number with cherry-picks or a long-lived branch, and D keeps the debt the decision drops. If one major outweighs that debt, D is the fallback. The owner chooses.

### Slices `[proposed]`

| # | Title | Scope | Gates |
|-|-|-|-|
| 1 | `test(coding): run the skill-authoring suite on local-docker` | The suite drives `LocalDockerSandboxClient`, with the in-container CLI pointed at the file's llmock as `claude-cli.integration.test.ts` does, through `COGMO_TEST_HOST_ADDRESS` on a rootless daemon. It serves every packaging option: a skills toolchain bump stops needing a Daytona record run. | The suite replays in `.github/workflows/sysbox-e2e.yml` (Container E2E once the sysbox removal renames it), which bakes `cogmo-devbase:test` and gains it in its suite list, or in the integration tier ([Open decisions](#open-decisions)). |
| 2 | `feat(sandbox)!: remove the daytona backend` | Inventory row 2. `git-remote` code stays, unreachable, for slice 3. | `pnpm typecheck && pnpm lint && pnpm knip && pnpm test`, the integration tier, and a frozen install. Tests: env validation refuses `daytona`; the probe refuses a `git-remote` row in each non-terminal status, names its id, leaves a pending migration unapplied, and passes with only terminal rows and with no `coding_tasks` table; `resume` rejects a Daytona state without a Docker call. `@inngest/test` replays on a `cancelled` task whose memo holds the claim and a Daytona state, each asserting its own effects: a targeted request for `checkout-feature-branch` fails as `step-not-found`, and a separate test of `coding-task-reconcile` on that row writes nothing; an execute memo through `checkout-feature-branch` reaches the next session step, `resume` rejects, and the catch leaves the row's status and failure as they were; a verify memo through `transition-pushed` opens the PR and writes `pr_metadata` with the status unchanged. And one on a `planning` task: a memo of the claim and a `present` `check-credentials` allocates a host-path worktree. |
| 3 | `refactor(coding): drop the git-remote transport` | Inventory row 3. `orchestrator.replay.test.ts`'s `base_missing` case goes: an unfinished `base_missing` run holds a `git-remote` assignment the probe refuses, so only a run whose row has ended can replay that memo; whatever it then throws, the catch writes only to a non-terminal row. | Unit files touched; the integration tier with `verify-orchestrator.integration.test.ts`'s peers; the mirror tick's tests. |
| 4 | `refactor(skills): drop the per-backend branches` | Inventory row 4. | Unit files touched; `sysbox-e2e.yml`'s skills suites. |
| 5 | `refactor(sandbox): collapse the capability flags` | Inventory row 5. | `pnpm typecheck && pnpm knip`, unit files touched, `sysbox-e2e.yml`. A replay of a Daytona `create-container` memo fails at the parse, asserted as that rejection: on plan before `persist-container-id`, on execute before `persist-sandbox-created`. `git grep -i -e daytona -e git-remote -- apps .github pnpm-workspace.yaml .env.example` returns only: the env refusal and the drain probe with their messages and tests, `resume`'s rejection test, the `git-remote` assignment variant with its three reader arms and their tests, the stored `resource_usage` backend in `agent/coding/store/store.test.ts`, and `apps/server/migrations/`. |

### Open decisions

- **Release packaging**, above.
- **Where slice 1's suite runs.** It replays on every PR through `DaytonaMock`. On Local-Docker it needs `cogmo-devbase:test`, which only `sysbox-e2e.yml` bakes, and the merge gate doesn't read that workflow (design/ci.md → Target layout item 6). Either the integration tier bakes devbase, at a build per PR, or the composed seam leaves the gate until that workflow joins it, and the suite moves to a Vitest project of its own that the workflow runs: the integration project collects every `*.integration.test.ts` (`vitest.config.ts`), and the workflow selects files within that project, so excluding the file there would skip it in both.

## Daytona Backend `[confirmed]`

Awaiting removal ([Daytona Removal](#daytona-removal)); this section describes the code until then.

The Daytona backend runs task sandboxes on Daytona's managed cloud (default) or self-hosted Daytona instance. Daytona owns sandbox isolation and lifecycle. Cogmo drives via the [Daytona TypeScript SDK](https://www.daytona.io/docs/typescript-sdk/daytona/).

**Two phases shipped:** Phase 3a (PR #173) lifted skills container-tier onto Daytona — worktree-less, ephemeral, ephemeral askpass-less. Phase 3b (PRs #183 / #192 / #196) wired coding-delegation through the `git-remote` working-tree transport: orchestrator force-pushes a `cogmo/run/<task-id>` ref, the SDK's `git.clone` rehydrates it inside the sandbox, askpass material is uploaded via `fs.uploadFiles`. Both flows share the same `SandboxClient` interface; consumers branch on `capabilities.workingTreeTransport`.

Production-ready for the coding-delegation `git-remote` flow against a single user's traffic. Skills container-tier tasks do not run here: their supervisor needs a stdin that streams, which the PTY path buffers until it ends (see [skills.md → Warm pool](skills.md#warm-pool-confirmed)). Subsections that need real-traffic validation before they graduate to fully-trusted status carry their own `[proposed]` markers below — `Streaming exec` and `Keepalive` specifically.

### Authentication & deployment

API-key auth. The key is stored as `daytona_api_key` in the encrypted `secrets` table per [infrastructure.md](infrastructure.md) → Secrets — the same path LLM provider keys, channel tokens, and the GitHub PAT take. The setup wizard prompts for it on first run; non-interactive bootstrap accepts a `COGMO_DAYTONA_API_KEY` (with `_FILE` variant) which is migrated into the secrets table on first boot and not consulted thereafter.

Base URL is configuration, not credential — `DaytonaSandboxClientOptions.apiUrl` carries the value (`undefined` = Daytona Cloud), populated at startup. Override via `DAYTONA_API_URL` env. The choice is deployment-time; Cogmo doesn't switch between cloud and self-hosted at runtime.

`DaytonaSandboxClientOptions.organizationId` is similarly deployment-time — populated from `DAYTONA_ORGANIZATION_ID` env. Required when the API key has multi-org access; Daytona returns 403 on `list({}, 1, 1)` if the org isn't pinned.

#### Keepalive `[proposed]`

Daytona's default `autoStopInterval` reaps idle sandboxes after 15 minutes. Coding tasks stream model output for tens of minutes with arbitrary inter-token latency, which Daytona reads as "idle." The client starts a `refreshActivity()` ticker per live sandbox, firing every 5 minutes, to reset the auto-stop countdown. The ticker stops on `delete(session)` / `deleteByTaskId(taskId)` / `shutdown()`. `setInterval` handles are `unref()`'d so the Node process can exit cleanly when nothing else holds the loop open.

### Working-tree transport — git as transport

Applies only when `SessionSpec.worktree` is set — i.e. coding-delegation tasks. Skills container-tier sessions omit `worktree` and skip the git ceremony entirely (`create()` → `exec()` → `delete()`).

Working-tree material moves between orchestrator and sandbox via an ephemeral branch on the repo's GitHub remote. This matches the published pattern of remote AI-agent-sandbox products that need to push state into a managed VM: Codex Cloud and Devin both clone task state into their sandbox via git, and Daytona ships `sandbox.git.clone()` and `sandbox.git.push()` as first-class SDK methods — signalling the same expected flow. Local-IDE products (Cursor edits a checkout in place; Codespaces clones for the user's IDE) operate on a different axis and aren't precedent for the orchestrator-pushes-state direction.

Per-task lifecycle (worktree-bearing sessions):

1. Orchestrator pushes the local worktree to `cogmo/run/<task-id>` on the repo's configured GitHub remote.
2. Sandbox `sandbox.git.clone(remoteUrl, /workspace, branch=cogmo/run/<task-id>, ...)` using the per-task PAT material slice 4 already provisions.
3. Claude Code commits inside the sandbox.
4. Sandbox `sandbox.git.push(...)` back to the same temp branch.
5. Orchestrator `git fetch`es the branch into its local mirror; downstream slice-4 verify+PR-open code consumes the result branch.
6. Cleanup: temp branch deleted on task teardown (success or failure).

Why git: native delta compression on push/fetch (matters for repos > 100MB), no inbound network requirement (managed sandboxes don't accept inbound ssh — rules out rsync), no bespoke tar/upload code, and slice 4 already pushes a result branch — the Daytona path adds the start-state push, nothing else.

#### Orphan branch cleanup `[confirmed]`

Cleanup follows the **hybrid event-driven primary + cron safety-net** pattern dominant across Renovate, Dependabot, GitHub-native, and the off-the-shelf stale-branch-action ecosystem. Two Inngest functions, both in `src/agent/coding/`:

1. **Event-driven primary** (`cleanup-run-branch.ts`). Subscribes to `coding/task/pr-opened` and `coding/task/failed` (idempotency keyed on the event name and `event.data.taskId`, so duplicate fires of one event for the same task collapse to one execution). On `failed` it keeps the branch, the only copy of a failed git-remote task's work ([coding-delegation.md → Failed-run branch retention](coding-delegation.md#failed-run-branch-retention-confirmed)); on `pr-opened` it resolves the GitHub identity, derives `ref = heads/${runBranchFor(taskId)}`, calls `octokit.git.deleteRef`. Default Inngest retries (3) handle transient 5xx and secondary rate-limit; 404 + 422 are swallowed (already-deleted is idempotent success); 409 (protected branch) and other statuses propagate. Identity is loaded inline (NOT inside `step.run`) so the PAT + SSH private key never become a step return value — Inngest persists step returns into its state store, and we don't want credentials there. This catches 99% of cases immediately.

2. **Weekly cron safety-net** (`cleanup-orphan-run-branches.ts`). Cron `0 4 * * 0` — Sunday 04:00 UTC, `retries: 2` so a transient list-repos / sendEvent failure doesn't lose the entire week's sweep. Lists managed coding repos, fans out via `step.sendEvent` (one `coding/run-branch-sweep/repo` event per repo) to a per-repo handler with its own retry lane and `concurrency: { limit: 2 }` to bound GitHub-token pressure. The per-repo handler walks `cogmo/run/*` refs via `octokit.paginate(octokit.git.listMatchingRefs, ...)` (so >100-ref repos still get fully swept), batch-loads the matching `coding_tasks` rows via `getTasksByIds`, and force-deletes refs whose task is **(terminal AND its retention clock — `plan_approved_at`, else `created_at` — is >7 days old) OR has no row at all**. Non-terminal tasks are never swept regardless of age — stuck approvals belong to the user. Per-delete failures `continue` the loop with an `errors++` counter so one bad ref doesn't block the rest of the week's sweep.

The 7-day retention applies only to the cron's stale criterion. The event-driven path deletes immediately on `pr-opened`; a failed task's branch waits out the retention so the user can fetch the work. New events introduced for this design: `coding/task/failed` (emits from every failure path in plan + execute + verify), `coding/run-branch-sweep/repo` (cron fan-out).

The slice-4 PR namespace `cogmo/<idShort>` (different namespace from `cogmo/run/*`) stays untouched until the user merges/closes — GitHub's repo-level `delete_branch_on_merge` setting handles those for free. The cron's prefix filter `heads/cogmo/run/` matches only the run-branch namespace, so PR branches are out of scope by construction.

### Streaming exec `[confirmed]`

Two backends share the `ExecStreamingHandle` contract, selected per call by `opts.attachStdin`. Output-only execs (`attachStdin: false` or omitted) take the **session-logs WebSocket** path; execs that need real stdin (`attachStdin: true`) take the **PTY** path. Downstream code stays backend-agnostic — both are `ExecBackend` adapters on the shared [Exec lifecycle](#exec-lifecycle-confirmed).

**Output-only (session-logs WS, `exec-streaming.ts`).** `executeSessionCommand({ runAsync: true })` returns a command id, then `getSessionCommandLogs(sessionId, commandId, onStdout, onStderr)` opens a WS with separated stdout/stderr callbacks. This is the right path for pure-output commands because (a) the WS provides demuxed streams, matching the local-Docker dockerode shape downstream code depends on, and (b) session commands are cheaper than PTY sessions.

**Stdin-attached (PTY, `exec-pty.ts`).** Daytona's session-command stdin (`sendSessionCommandInput` over HTTP) has no remote-EOF channel: for `runAsync: true` the daemon pins the FIFO open with a long-running `sleep`, so any caller that relies on stdin EOF as a shutdown signal (e.g. `claude --input-format stream-json`) wedges. `createPty()` exposes a real bidirectional WebSocket with `kill()` and `disconnect()` RPCs; the wrapper:

- Buffers caller writes on the returned `Writable`; on `.end()`, uploads the payload to a tmpfile under `/tmp/cogmo-pty-stdin-<uuid>.bin` via `fs.uploadFile` and creates the PTY session.
- Sends one shell line into the PTY: `exec bash --norc --noprofile -c 'cat <stdinPath> | exec <argv> 2> <stderrPath>'`. The outer `bash --norc --noprofile -c` swap replaces Daytona's default interactive shell atomically with a non-interactive bash — no readline, no `PROMPT_COMMAND`, so the OSC title / mode-reset chain bash normally emits when transitioning out of interactive mode doesn't pollute stdout. The inner `cat <stdinPath> | exec <argv>` pipes stdin: claude 2.1.138 silently exits 0 with no output when stream-json input arrives via a regular file FD (`cmd < file`), so the `cat | exec` pattern hands the CLI a real pipe FD whose EOF arrives when `cat` drains. `exec` replaces the inner bash with the target binary so PTY exit = target binary exit, no marker parsing.
- Sets `NO_COLOR=1` in the PTY's env block to suppress ANSI escapes on stdout (PTY's stdout is still a TTY for the child).
- Redirects child stderr to `/tmp/cogmo-pty-stderr-<uuid>.log` so the PTY's combined onData channel carries clean stdout JSONL; the wrapper downloads + emits the stderr file via the stderr `Readable` after the PTY exits.
- On teardown, kills the PTY unless it reported an exit code, disconnects, and deletes both tmpfiles via `fs.deleteFile` (best-effort; sandbox teardown sweeps `/tmp` anyway).
- Registers `PtyHandle.wait()` as soon as the PTY exists. In `@daytona/sdk` 0.214 it settles on the `exited` control frame or on the WS closing: a normal close (1000) with no parseable reason reads as exit 0; an abnormal close (1006) resolves it with no exit code, which the exec reports as `no_exit_code` and still kills the PTY, since the remote command may run on; and a `wait()` first called after such a close never settles. `kill()` sets no exit code either, and one that 404s finds the PTY gone.

WS reality the wrapper hides:

- **Callbacks are per-chunk, not per-line.** Consumers wanting lines do their own splitter (`split2` etc.) on the returned `Readable`.
- **Exit code arrives separately.** The WS closes when the command exits; the wrapper then fetches `getSessionCommand(sessionId, commandId)` to read the exit code, before deleting the session, after which it 404s.
- **No per-command kill.** `dispose()` calls `deleteSession(sessionId)`. So that it touches no other command, the wrapper allocates **one Daytona session per `execStreaming()` call**.
- **No WS heartbeat.** The wrapper relies on the client's per-sandbox `refreshActivity()` ticker (see Authentication & deployment) to keep the sandbox alive across long execs.
- **Command completion fires on the session shell's exit.** Daytona detects "the command finished" by the session's bash process exiting; it doesn't poll the target binary directly. `buildShellCommand` therefore invokes the argv as a normal child of bash (`cd <wd> && env K=V <argv>`) — never via bash's `exec` builtin, which would replace the shell process and prevent the completion event from firing. Daytona [#2513](https://github.com/daytonaio/daytona/issues/2513) tracks the missing async-exit notification; running the target as a shell child gives the shell a clean exit to report.
- **WS close is the only completion signal, and it isn't reliable.** Daytona [#2513](https://github.com/daytonaio/daytona/issues/2513) calls this out explicitly — there is no promise-based exit notification today; the WS closing is what tells the wrapper the command finished. Daytona [#2510](https://github.com/daytonaio/daytona/issues/2510) shows the WS sometimes fails to close. The total + idle timeout pair on `ExecOptions` (see [Wall-clock and idle timeouts](#wall-clock-and-idle-timeouts-confirmed) above) is the upper bound: a deadline settles the exec as `timed_out` without waiting for the WS, then tears it down with `deleteSession` (Daytona [#2510](https://github.com/daytonaio/daytona/issues/2510)'s recommended explicit-cleanup path). A `deleteSession` that fails leaves the WS open and is logged; it never holds the exec.

`claude` is wrapped by `stdbuf -oL -eL` inside the sandbox to defeat its block-buffering bug ([anthropics/claude-code#25670](https://github.com/anthropics/claude-code/issues/25670)). `stdbuf` is in coreutils on every reasonable base image. If a future image lacks it, fall back to `script -qfc 'claude …' /dev/null`.

Fallback if the WS proves flaky on a long task: HTTP-poll the same logs endpoint with a byte offset (~1s latency, AWS-SSM/CloudWatch pattern). Gated behind a feature flag, not a hot-swap.

### Custom image

The image declared in `SessionSpec.image` is referenced via Daytona's `Image.base("registry/path:tag")` — no Dockerfile rebuild on Daytona's side. Cogmo-owned images (`cogmo/devbase` for coding-delegation) are published to a registry Daytona can pull from (Docker Hub or GHCR); third-party images (e.g. `python:3.14-slim` for skills container-tier) come straight from their published location.

**Initially public-registry only.** The Daytona TS SDK does not expose a private-registry-credential API; private registries are added via the Daytona Dashboard → Registries panel before referencing the image. Cogmo-owned images publish to a public namespace (GHCR public) until that gap closes upstream or a deployer explicitly opts into the dashboard flow.

### Snapshot prewarm `[confirmed]`

Daytona's `daytona.create({ image })` lazy-pulls and snapshots the image on first use. The pull-and-build can take 5–15 minutes for a fresh cogmo-devbase tag, but the SDK's `waitUntilStarted` caps at a 60-second default — so the first coding-delegation task after any cogmo version bump times out before the snapshot is ready, and concurrent retries each kick off their own duplicate build server-side.

`DaytonaSandboxClient` pre-bakes a named snapshot via `daytona.snapshot.create({ name, image })` so subsequent `daytona.create({ snapshot: name })` calls hit Daytona's runner cache (~1 s provisioning). Mechanism:

- `ensureImagePresent(image)` derives a stable snapshot name from the image string (`ghcr.io/iskhakovt/cogmo-devbase:1.66.0` → `cogmo-cogmo-devbase-1.66.0`). `snapshot.get(name)` first; if `ACTIVE`, done. If `BUILDING`/`PENDING`/`PULLING` (race with another instance), poll until terminal. If `ERROR`/`BUILD_FAILED`/`INACTIVE`/`REMOVING`, fire-and-forget the stale row's delete and rebuild under a fresh `<base>-r-<hex>` name. If 404, build under the derived name. `snapshot.create()` blocks until terminal — the SDK polls server-side state internally; Cogmo wraps the call in a tight retry envelope that fires only on the Daytona-side internal-registry race signature (`repository … not found`), so persistent failures (Dockerfile errors, auth, validation) surface immediately.
- **Rebuild-under-fresh-name** sidesteps the async `REMOVING` race: Daytona's `snapshot.delete` returns 2xx immediately but the row drains in the background, and a follow-up `snapshot.create` against the same name 409s while the row is in `REMOVING`. The rebuild uses 32 bits of fresh entropy on the suffix, so the warm path doesn't wait for the stale row's cleanup. Daytona's own reaper eventually disposes of the orphan; if it doesn't, the per-version snapshot GC sweep (deferred, see below) backstops it.
- **409 recovery on first build** covers a separate race: Daytona's `snapshot.create` occasionally leaks a stub row when its internal retry re-attempts the same name after a transient `repository … not found` failure — attempt 0 fails before commit, attempt 1 then 409s on the conflict. Both `ensureImagePresent` and the lazy task-path `create()` go through a single `#buildWithConflictRecovery` helper that catches `DaytonaConflictError` once and rebuilds under `<name>-r-<hex>`. The same path also makes the concurrent-warmer race benign — if two callers both pass the initial `snapshot.get` NotFound, the loser pays a duplicate build but neither fails.
- `ensureImagePresent` memoises one in-flight promise per image. Concurrent callers share the same warm cycle; failures evict the cache so the next call retries fresh. The cache holds the name that's actually `ACTIVE` after `#ensureSnapshotActive` resolves — `create()` always dispatches against a verified-live snapshot.
- `ensureImagePresent` returns `void` and skips warming for unversioned tags (`:latest`, no tag) — `snapshot.create` rejects `:latest` with `Images with tag ":latest" are not allowed`. In that case `daytona.create()` falls back to the lazy `{ image }` path.
- `create(spec)` checks whether the image has a successful warm in the in-process map. If yes, dispatches `daytona.create({ snapshot, labels, autoStopInterval, envVars })`. If no, falls back to the lazy `daytona.create({ image, resources, ... })`. `CreateSandboxFromSnapshotParams` has no `resources` field — resources bake into the snapshot at `snapshot.create` time and the snapshot path inherits whatever was baked. The lazy `{ image }` path still receives `spec.resourceLimits` directly.
- `ensureImagePresent(image, resourceLimits)` forwards `resourceLimits` to `snapshot.create({ name, image, resources })` so the consumer's intent is baked into the snapshot at warm time. Without this, every snapshot-path session would silently inherit Daytona's platform default (1 cpu / 1 GiB RAM / 3 GiB disk) and erase consumer-specific choices — notably skills container-tier's 1 GiB disk floor and coding-delegation's 2 cpu / 2 GiB RAM defaults. Boot pairs each image with its consumer's limits explicitly; the per-task `step.run("ensure-image-present")` passes `spec.resourceLimits` so a task-time first warm bakes the right values too.

Boot fires `scheduleSandboxImageWarm` (devbase + skills image, each paired with its consumer's resource limits) non-blocking so the orchestrator's `cogmo serve` doesn't wait. The helper retries `ensureImagePresent` per image with 5s → 10s → 20s → 40s → 60s backoff (capped, ~20 attempts ≈ 20 min total) so a transient provider blip doesn't leave the image cold until the first task pays the cold start — the per-task `coding-task-start` Inngest function pins `retries: 0` because plan-mode CLI sessions aren't replay-safe, so the boot path owns the retry. After exhaustion the helper logs and gives up; the coding orchestrator's `step.run("ensure-image-present")` awaits the same memoised promise and triggers a fresh warm cycle on first task arrival (a failed prior warm has evicted the cache).

The snapshot name encodes the image tag, so a cogmo bump that changes the devbase tag triggers a fresh snapshot. Old snapshots accumulate on Daytona's account across releases; manual GC via the dashboard handles that.

### Secret material

Per-task askpass material (PAT + SSH signing key) is uploaded via `fs.uploadFiles()` (the bulk endpoint — never serial `uploadFile`, see [daytonaio/daytona issue tracker](https://github.com/daytonaio/daytona/issues) and the [hermes-agent perf report](https://github.com/NousResearch/hermes-agent/issues/7362) showing 5 min → < 2 s for typical worktrees). Permissions are set in a follow-up `fs.setFilePermissions()` call (the upload endpoint takes no mode), targeting `0600` on the PAT + signing key, `0700` on the parent directory. Sandbox destruction wipes them — no separate cleanup step. Same path layout (`/tmp/cogmo-askpass/`) as the Local-Docker bind-mount so the in-container helper script is identical across backends. `/tmp` rather than the container root because Daytona's toolbox uploads as the sandbox image's non-root user (`vscode` in cogmo-devbase), which can't `mkdir /<anything>` at `/`.

### Git auth

The Daytona TS SDK's `sandbox.git.clone() / push()` convenience methods accept **HTTPS + username/password only** — the GitHub PAT goes in the `password` slot. SSH is not exposed at the SDK layer.

The slice-4 askpass design works as-is on Daytona because the two auth concerns split cleanly:

- **Push auth (HTTPS + PAT)** — `sandbox.git.push()` directly.
- **Commit signing (SSH key)** — already shells out via `git -c gpg.format=ssh -c user.signingkey=<path> commit -S` regardless of backend, so the SDK-level limitation never bites.

Any future SSH-clone path (private repo without a PAT, mirror over `git@`) shells out via `process.executeCommand` with `GIT_SSH_COMMAND` set — same workaround the local-Docker backend uses internally for `git push`.

### Out of scope for this backend

The Daytona backend does not run the Cogmo Docker socket proxy, the systemd cgroup parent, or the host-side reaper. Daytona owns sandbox isolation and lifecycle. Sibling containers spawned from inside the sandbox (testcontainers, `docker compose`) are visible only to Daytona, not to Cogmo's audit log — capability flag `siblingContainers: 'sandbox-internal'` advertises this. The Local-Docker backend's `containers` / `networks` / `volumes` / `cogmo_instances` tables are not used by the Daytona backend.

`ResourceLimits.pids` is silently ignored — Daytona's `Resources` shape has only `cpu` / `gpu` / `memory` / `disk` fields, no per-sandbox process-count cap. If pid-cap is load-bearing for a workload (fork-bomb defence inside the sandbox), set up cgroup limits via `process.executeCommand` after `create()` instead.

`ResourceLimits.disk_bytes` is optional and forwarded to Daytona's `disk` field (rounded up to GiB, floored at 1 GiB to honour the platform minimum). Omit to accept Daytona's platform default — currently 3 GiB. Skills container-tier sets `disk_bytes: 1 GiB` in `DEFAULT_RESOURCE_LIMITS` (the image plus typical scratch fits in <500 MB; the 1 GiB floor is 3× over-provisioned and frees up two thirds of the per-sandbox storage charge versus the platform default). Local-Docker silently ignores `disk_bytes` — runc HostConfig has no native disk quota and the supervisor doesn't set one.

### Crash recovery

`SandboxSessionState` for the Daytona backend stores `{ type: "daytona", taskId, sandboxId }`. On orchestrator restart mid-task, `client.resume(state)` re-attaches to the existing sandbox via the Daytona API. If the sandbox was reaped (TTL exceeded, manual delete, provider-side eviction), `resume()` fails fast and the orchestrator marks the task failed.

## Module Structure `[confirmed]`

```text
src/sandbox/
  index.ts                     — public API: SandboxClient, SandboxSession, options, capabilities
  types.ts                     — shared schemas (labels, resource limits)
  labels.ts                    — the `cogmo.*` label keys
  factory.ts                   — selects backend from SANDBOX_BACKEND env
  supervisor.ts                — LocalDockerSandboxClient: container lifecycle, socket allocation, reconcile
  exec.ts, exec-run.ts, exec-state.ts — exec lifecycle (pure transition table + driver)
  docker-facade.ts             — narrow dockerode interface
  mark-container-running.ts, mark-container-exited.ts, reap-container.ts, kill-and-remove-container.ts,
  insert-child-container.ts, mark-child-running.ts, mark-child-exited.ts, reconcile-child-containers.ts
                               — one use case per container transition
  reap-network.ts, reap-volume.ts, reap-sandbox-object.ts
                               — network and volume reaps (Network and volume state machine)
  insert-task-network.ts, reconcile-task-networks.ts, race-cut-off.ts
                               — a task network's row insert, and its at-cap reconcile
  insert-or-supersede-volume.ts — a task volume's row, inserted, found or superseding another's
  volume-name-lock.ts          — the volume name lock, one per process
  store-failure.ts             — tells a store or driver failure from a bug; one transaction with its failure as a value
  reaper.ts                    — TTL + orphan + stale passes (Inngest cron)
  runtime.ts                   — runtime selection + availability check, rootless read
  askpass.ts
  cgroup-parent.ts
  store-container-rows.ts      — storeContainerRows: the proxy's ContainerRows over the store
  store-child-containers.ts    — storeChildContainers: the proxy's ChildContainers over the store and the daemon
  store-task-networks.ts       — storeTaskNetworks: the proxy's TaskNetworks over the store and the daemon
  store-task-volumes.ts        — storeTaskVolumes: the proxy's TaskVolumes over the store
  proxy/
    index.ts, http-io.ts         — Docker API proxy: the HTTP edge
    forward.ts                   — forwarding under the canonical path, response relays
    upgrade.ts                   — an upgrade's checks: its framing, its route and the protocol it names
    upgrade-forward.ts           — an upgrade sent with the client's later bytes held until the daemon's 101; a refusal relayed
    request-path.ts              — request target parsing, canonical path, API version floor
    router.ts                    — the route table
    plan.ts                      — each route class's checks, to a forward or a rejection
    child-plan.ts                — a child's create, start and removal, with the row write each answer brings
    create-forward.ts            — a container, network or volume create, its answer read and its row recorded before the reply
    task-sockets.ts              — the per-task sockets: a path per registration, serving or retiring, the teardown order
    in-flight-creates.ts         — a task socket's admitted creates, which the cap counts and teardown waits for
    create-cap.ts                — a per-kind create cap: the count, its reconcile against the daemon, and the admission
    child-writes.ts              — the child writes over ChildContainers, failures mapped to answers
    network-plan.ts              — a network's create, inspect, removal and list
    network-writes.ts            — the network reads and writes over TaskNetworks, failures mapped to answers
    volume-plan.ts               — a volume's create, inspect, removal and list, under the volume name lock
    volume-writes.ts             — the volume reads and writes over TaskVolumes, failures mapped to answers
    volume-ownership.ts          — volume ownership: the row and the inspected labels (pure)
    ownership.ts, network-ownership.ts, network-endpoint.ts
                                 — container and network ownership; connect and disconnect (pure)
    network-create-policy.ts, volume-create-policy.ts
                                 — the network and volume create body policies (pure)
    response-filters.ts          — container, network and volume list, event and network inspect filters, created ids
    create-policy.ts, exec-policy.ts, body-schemas.ts, key-rules.ts, create-fields.ts,
    resources.ts, platform.ts, sysbox-env.ts
                                 — create and exec body policies (pure)
    daemon-lookups.ts            — image inspect, platform, rootless mode, bridge gateway, ref resolve and volume inspect reads
    image-create-query.ts        — the POST /images/create query policy (pure)
    exec-ids.ts                  — the capped per-socket exec ids
    rejection.ts, types.ts       — ProxyRejection, TaskScope, DaemonLookups, RefLookups, ContainerRows,
                                   TaskContainerRow, ChildContainers
  daytona/
    client.ts                  — DaytonaSandboxClient
    session.ts                 — DaytonaSandboxSession (exec, fs, git)
    exec-streaming.ts          — session-logs WS exec
    exec-pty.ts                — PTY exec for stdin-attached commands
    askpass-upload.ts, auth.ts, dispose.ts, probe.ts, shell-quote.ts
  store/
    schema.ts                  — cogmo_instances, containers, networks, volumes (Local-Docker only)
    index.ts                   — SandboxStore interface + Drizzle impl
```

The ephemeral-branch push and fetch for Daytona's `git-remote` transport live with coding delegation (`src/agent/coding/`). The tRPC control plane for an extracted proxy (Deployment Topology) is not built.

The Daytona backend in-tree alongside Local-Docker. If the provider list grows, individual backends extract to separate packages — the abstraction is designed for it (matches the OpenAI Agents SDK's in-tree-Docker + out-of-tree-everything-else pattern).

## Reference Implementations

### Abstraction `[proposed]`

| Project | Read for |
|-|-|
| [openai/openai-agents-python](https://github.com/openai/openai-agents-python/tree/main/src/agents/sandbox) | Canonical `BaseSandboxClient` / `BaseSandboxSession` shape, discriminated options + state, `resume()` contract, in-tree Docker + UnixLocal reference impls. |
| [openai/openai-agents-js](https://github.com/openai/openai-agents-js/tree/main/packages/agents-core/src/sandbox) | TypeScript projection of the same shape — closest match for our types. |

### Local-Docker Backend `[confirmed]`

| Project | Read for |
|-|-|
| [buildkite/sockguard](https://github.com/buildkite/sockguard) | Ownership-label mechanics, endpoints to intercept/block, authz check pattern. Archived but the closest conceptual match. |
| [CpuID/dockerd-ci-proxy](https://github.com/CpuID/dockerd-ci-proxy) | Label injection on create, self-identification pattern. Archived, tiny. |
| [Tecnativa/docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) | Endpoint category allowlist defaults. |
| [wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy) | Regex-based policy config as user-facing surface. |
| [gVisor rootless guide](https://gvisor.dev/docs/user_guide/rootless/) | The runtime upgrade path, and what blocks it on a rootless daemon ([google/gvisor#11543](https://github.com/google/gvisor/issues/11543)). |

### Daytona Backend `[proposed]`

| Project | Read for |
|-|-|
| [daytonaio/daytona TS SDK](https://github.com/daytonaio/daytona) | First-party SDK source — `sandbox.fs.uploadFiles`, `sandbox.git.clone/push`, `process.executeSessionCommand`, `getSessionCommandLogs`. |
| [Daytona TS SDK docs](https://www.daytona.io/docs/typescript-sdk/daytona/) | API reference. |

## Open Questions

- **Whether to support topology 2** for the Local-Docker backend (nested `dockerd` inside the task container). Use case not yet concrete; keep as future escalation.
- **Whether to adopt Inngest sandboxes as a backend** `[research]`. The SDK's experimental `step.sandbox` runs only on Inngest Cloud, on a paid plan: only the dev server forwards it there ([`cloudsandboxes.go`](https://github.com/inngest/inngest/blob/6a6416a0463c09cae59fb57722f779b4db28b7bc/cmd/internal/cloudsandboxes/cloudsandboxes.go)), and self-hosted `inngest start` doesn't serve it. It offers sandbox operations as memoized steps and an in-sandbox `inngest-tool` CLI that calls back into function-defined tools, at the cost of a Cloud account beside the self-hosted server and a sandbox provider tied to the orchestrator vendor. Its program shims need the static `inngest-tool` binary the SDK bundles, which the cogmo image drops (`Dockerfile`); `INNGEST_SANDBOX_TOOL` can point the SDK at a copy shipped another way.
