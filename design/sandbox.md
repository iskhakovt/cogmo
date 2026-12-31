# Sandbox

Isolated execution for whatever Cogmo shouldn't run in its own process: coding tasks ([coding-delegation.md](coding-delegation.md)) and the skills container tier ([skills.md](skills.md)). Untrusted MCP servers could follow.

## Purpose `[confirmed]`

One backend, **Local-Docker**: containers run as siblings on the host's Docker daemon, and a Cogmo proxy injects policy into every container a task creates.

- **Isolation** comes from a rootless daemon's user namespace, checked at boot ([Runtime](#runtime-confirmed)).
- **Consumers depend on `SandboxClient` and `SandboxSession`**, never on the Docker API.
- **The image is per session:** for coding the repo's devcontainer image, else `COGMO_DEVBASE_IMAGE` (the published devbase by default); `COGMO_SKILLS_IMAGE` for skills.
- **Tools that drive Docker** in a task, such as testcontainers and `docker compose`, create siblings through the proxy, each with a row the task's cascade reaps. Image builds aren't supported ([Builds](#builds-confirmed)).

## Backend Architecture `[confirmed]`

### Two interfaces

`SandboxClient` creates and finds sessions, and `SandboxSession` runs commands in one. The split follows the [OpenAI Agents SDK](https://github.com/openai/openai-agents-js/tree/main/packages/agents-core/src/sandbox). The types and their comments are in `src/sandbox/index.ts` and `exec.ts`.

| `SandboxClient` | Contract |
|-|-|
| `healthCheck()` | throws when the daemon is unreachable or misconfigured |
| `reconcileCrashedInstances(id)` | once at boot ([Crash Recovery](#crash-recovery-confirmed)) |
| `ensureImagePresent(image)` | pulls a missing image. Callers run it before `create`. `[residual]` Some skills paths compute `expiresAt` before that pull, so a slow one eats the margin that keeps the reaper behind the wall clock |
| `create(spec)` | [Lifecycle](#lifecycle-confirmed) |
| `resume(state)`, `tryResumeByTaskId(id)` | a session on a container that exists. One that another process instance started is never returned: it may still run that instance's commands. `resume` checks only that the Docker id exists and its row is this instance's, and throws otherwise. `tryResumeByTaskId` also needs a depth-0 row in `starting` or `running` and a running container, and returns null without one |
| `deleteByTaskId(id, fence?)` | removes the containers, networks and volumes the task's rows record, and resolves only once those containers are confirmed gone. A create that outlives the [teardown](#teardown-order-confirmed)'s wait can escape it, and a network or volume that won't go stays for a later pass. With a fence, every effect runs behind it |
| `shutdown()` | closes connections and listeners |

| `SessionSpec` | |
|-|-|
| `worktree`, `scratch`, `askpass` | host directories to bind: the worktree at `/workspace`, optionally read-only; `scratch` always read-write, and a missing one fails the create; `askpass`, which can hold the PAT, always read-only |
| `homeVolume` | a named volume at `/home/vscode`. Coding keeps the CLI's session there; skills omit it, since nothing may survive a task |
| `dependencyCache` | the skills venv volume. Only a session that runs no skill code gets it writable |
| `env` | the container's environment, never the host's `process.env` |
| `dockerSocket`, `network` | required, so every caller states them. `"none"` leaves only loopback, though a task with a socket can still create a child on the bridge |
| `egressSocket` | a socket to the [egress proxy](skills-egress.md#egress-proxy) and its CA file. Refused with `"bridge"`, and with `dockerSocket`, whose children may have a network |
| `readOnlyRoot` | a read-only root with sized tmpfs mounts, one of them for the exec wrappers' process groups. A command run under another `user` can't record its group, so it can't be stopped |
| `user` | the uid and gid, and which of `SETUID`, `SETGID` and `KILL` are kept. Absent: the image's user with none |

`exec` buffers up to 1 MiB per stream and sets `truncated` past it. `execStreaming` returns the streams, `exited`, which settles once and never rejects, its throwing form `wait()`, and `dispose()`. `exited` carries the exit code or an `ExecFailure`: `timed_out` (total or idle), `disposed` (by `dispose()` or an aborted `signal`), `transport_failed` or `no_exit_code`.

### Wall-clock and idle timeouts `[confirmed]`

| `ExecOptions` | Ends the exec when |
|-|-|
| `timeoutMs` | that much time has passed since `execStreaming()` was called, the start included |
| `idleTimeoutMs` | no output has come for that long once the command runs; restarted once more when the output ends, to bound fetching the exit code |
| `signal` | the caller aborts it |

Both timeouts are off by default, and each caller sets its own ([coding's](coding-delegation.md#per-callsite-exec-timeouts-confirmed)). Two are needed because an attach stream can stall with its socket open, and a total cap that fits `git checkout` is wrong for a CLI that streams for half an hour.

### Exec lifecycle `[confirmed]`

A pure transition table (`exec-state.ts`) driven by `runExec` (`exec-run.ts`):

```
starting ─started─► running ─stream_ended─► draining ─exit_code─► settled
any live state ─ deadline · dispose · start_failed · stream_failed ─► settled
```

- **Settling never waits on teardown.** A deadline or `dispose()` settles `exited` at once. A teardown that fails is logged, and the next `dispose()` retries it. `dispose()` itself resolves once the teardowns it caused have ended, including a retry asked for while a failing one still ran.
- **What a teardown stops.** The Engine API has no exec kill, and closing the socket leaves the process running. So each command runs under a `sh` wrapper that records its process group, and teardown signals the group from a second exec, TERM, then KILL at most 2 s later. A teardown gives up after 10 s.
- **The exit code is fetched before teardown**, which could change it, and again until the daemon has reaped the exec; `no_exit_code` if it hasn't within 2 s.
- **Deadlines cover the start.** What a start acquires after its settlement is torn down. Transport events that arrive during the start are held until its outcome.
- **The first settling event wins.** Later output is dropped.

### Session state

`{ taskId, containerRowId, dockerId }`. A handle can't cross an activity boundary, so the activity that creates a coding task's container returns the state, the workflow carries it, and a later activity runs only if the container it finds has that `dockerId`. The plan session, execute's first lookup and every teardown hold no state and work from the task id. The state is in workflow history alone.

### Backend selection

`SANDBOX_RUNTIME=runc`, its only value, turns the sandbox on; unset, Cogmo runs without one. `SANDBOX_BACKEND` accepts `local-docker` alone, the default, and any other value is refused before a database connection. No consumer branches on the backend. `[proposed]` A coding task on a [connector](connectors.md) never reaches `SandboxClient`.

## Local-Docker Backend

The supported daemon is rootless, on Linux with cgroup v2 and the systemd driver, which rootless Docker needs to apply limits. `[residual]` Boot checks rootless and `runc`, but not cgroups, so limits can silently not hold elsewhere.

### Topology `[confirmed]`

1. **The supervisor** creates session containers against the daemon.
2. **The Docker API proxy** gives each task that needs one a Unix socket, `${SANDBOX_PROXY_SOCKET_DIR}/<task-id>-<generation>.sock`, mounted at `/var/run/docker.sock`.
3. **Children are siblings**, not nested. Their lineage is in Cogmo's rows and, mirrored, in Docker labels. The proxy sets their runtime to `runc` too.

A private `dockerd` inside the task container is deferred until something needs one.

### Runtime `[confirmed]`

`runc` on a **rootless Docker daemon**.

**Boot refuses anything else** (`boot/sandbox.ts`, before the instance row): every daemon it runs containers on must list `name=rootless` in `GET /info`. `cogmo serve` checks the daemon its containers run on (`DOCKER_HOST`) and the one the proxy forwards to (`SANDBOX_HOST_DOCKER_SOCKET`). Both must be the same daemon, or boot refuses: cleanup, the reaper and cap reconciliation use the first only, so a child on another would keep running after its row is closed. Boot compares the `ID`s in the two answers, trusting that no two daemons share one, and refuses a daemon that gives none. A `cogmo skills` command checks that the first is rootless when it first builds its client.

- `SANDBOX_ALLOW_ROOTFUL_DAEMON=true` accepts a daemon known to be rootful, with a warning. It doesn't accept one whose mode is unknown: a read that fails, takes over 60 s or has the wrong shape is refused all the same. `SecurityOptions: null` is Docker's empty list and reads as rootful.
- The proxy reads `/info` by the same rule, and publishes no port on a daemon whose answer breaks it.
- `[residual]` The later check that `runc` exists has no deadline (`todo.md`).

**The daemon's user namespace is the boundary.** Root in a container maps to the daemon's host user, so an escape lands on that user, not on host root; a kernel exploit can still reach host root. That user owns the daemon, and through it the app's container and secrets. Every container shares one uid mapping, so a task's uid 1000 is also the app's. [Hardening](#hardening-proposed) narrows this.

`pnpm dev` leaves the sandbox off unless `SANDBOX_RUNTIME` is set.

#### Alternatives

Measured on 2026-12-02 on a rootless Docker daemon, with gVisor release-20260406 (systrap).

| Option | Verdict | Why |
|-|-|-|
| Sysbox | dropped | needs a rootful daemon, and upstream fixes lag ([nestybox/sysbox#947](https://github.com/nestybox/sysbox/issues/947)) |
| gVisor on the rootless daemon | blocked upstream | it can't create cgroups through systemd there (our test; [google/gvisor#11543](https://github.com/google/gvisor/issues/11543) reports the same under rootless Podman), and `--ignore-cgroups` leaves memory and pids unlimited. It reaches the proxy socket only with `--host-uds=open`. Overhead: 2–15× on file-heavy work, ~4× per process spawn, ~2.7× on a typecheck, ~460 ms per start. Revisit when rootless `runsc` enforces cgroups |
| gVisor on a rootful daemon | rejected | a proxy bypass would reach host root |
| A VM per task (Kata, Firecracker) | not pursued | KVM, a guest's memory per task, and a new transport for the proxy. One VM per [worker](#worker-split-proposed) is cheaper |
| A managed provider | rejected | [Daytona Removal](#daytona-removal) |

#### Hardening `[proposed]`

1. `[confirmed]` **Create fields.** Every container the supervisor creates runs with `no-new-privileges` and `CapDrop: ALL`. A skills worker or one-shot keeps `SETUID`, `SETGID` and `KILL` for its supervisor; none of the three passes a file's permissions. A child gets `no-new-privileges` and only capabilities from a fixed list ([Create policy](#create-policy-confirmed)). The default seccomp profile stays, since it denies the new user namespaces many kernel exploits start from.
2. **A uid range per container.** Rootless Podman with `userns = "auto"` maps each container's root to an id that owns nothing; bind mounts would need `:idmap` to keep the worktree's ownership. A spike decides whether Podman becomes the supported engine; Cogmo targets one. The fallback is a second rootless daemon, under another host user, for tasks only.
3. **The [worker split](#worker-split-proposed).**

### Worker split `[proposed]`

Core (agent loop, transport, database, secrets) runs apart from the workers that run untrusted code, on another host, VM or user, so an escape reaches the worker's credentials and not core's. A worker dials in as a [connector](connectors.md#coding-on-a-connector-proposed) and runs containers on its own daemon; core holds no Docker socket. The whole backend (supervisor, proxy, daemon) moves to the worker. Across hosts it replaces the [sidecar's](#deployment-topology-proposed) split-hosts transport. It needs its own design: what crosses the wire (credentials, the worktree, skill `ctx` calls), and how the skills pool and MCP servers become worker jobs.

### Data Model `[confirmed]`

Owned by `src/sandbox/store/`.

```sql
CREATE TYPE container_runtime AS ENUM ('sysbox-runc', 'runc');  -- Cogmo writes runc; older rows may carry sysbox-runc
CREATE TYPE container_status  AS ENUM ('starting', 'running', 'exited', 'reaped');
CREATE TYPE container_reaped_reason AS ENUM ('ttl_expired', 'cascade', 'dead_instance', 'crash_reconcile', 'start_failed', 'unknown');

containers (
  id               UUID v7 PK,
  docker_id        TEXT NOT NULL UNIQUE,
  parent_id        UUID REFERENCES containers(id),  -- null = created by Cogmo directly
  root_task_id     UUID NOT NULL,                   -- no FK: not every container belongs to a coding task
  depth            INT NOT NULL,                    -- 0 = a session's container, 1 = a child
  image            TEXT NOT NULL,                   -- a child's: the name the task asked for
  runtime          container_runtime NOT NULL,
  labels           JSONB NOT NULL,                  -- ContainerLabelsSchema
  resource_limits  JSONB NOT NULL,                  -- ResourceLimitsSchema { cpus, memory_bytes, pids }
  status           container_status NOT NULL,
  reaped_reason    container_reaped_reason,         -- set iff reaped (CHECK); `unknown`: reaped before the column existed
  ttl_expires_at   TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  exited_at        TIMESTAMPTZ,
  instance_id      UUID NOT NULL                    -- cogmo_instances.id
)

cogmo_instances (
  id         UUID v7 PK,
  host       TEXT NOT NULL,
  pid        INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stopped_at TIMESTAMPTZ,                           -- null = open
  serve_instance_id UUID NOT NULL REFERENCES serve_instances(id)   -- the process it belongs to
)
```

- `sandbox_objects` holds the networks and volumes a task created through the proxy, told apart by `kind` (`sandbox_object_kind`: `network`, `volume`). It has the same lineage, a `created | reaped` status (`sandbox_object_status`) and a `sandbox_object_reaped_reason`, tied by a CHECK. `docker_id` is unique across every network row, and for volumes among `created` rows only.
- There is no exit code: a reap removes the container before anything reads it.
- **An instance** is one sandbox client in one process. A graceful stop closes its row, unless the skills pool or the sandbox didn't shut down in time. Then, as after a crash, it stays open until the next boot's reconcile. Nothing reads `host` or `pid`, so **a crashed instance counts as live until then** (`todo.md`).
- A `cogmo skills` command has an instance row while its client exists, and runs no reconcile. A serve that boots meanwhile closes the row and reaps its containers.
- `serve_instances` belongs to `src/serve/` ([skills.md → Data model](skills.md#data-model-confirmed)).

### Label Schema `[confirmed]`

| Label | Value |
|-|-|
| `cogmo.managed` | `"true"`: Cogmo's own |
| `cogmo.instance` | the instance that created it; an object of an instance that isn't open is an orphan |
| `cogmo.root_task` | the cascade's scope |
| `cogmo.parent` | the parent container's Docker id, empty for a root |
| `cogmo.depth` | 0 or 1 |

The database decides; the labels mirror it, and are what finds an object with no row.

### Proxy Design

The proxy (`src/sandbox/proxy/`) runs inside `cogmo serve`. Each task has its own socket, mounted into its depth-0 container and nowhere else, so **the socket is the caller's identity** and there are no tokens. `router.ts` classifies a request against the route table, `plan.ts` runs its class's checks, and `forward.ts` or `upgrade-forward.ts` sends what passed. The checks are pure, over injected daemon and store reads.

#### Enforced today `[confirmed]`

- A path the route table doesn't list is denied.
- Container, exec, network and volume routes work only on the task's own objects.
- Create bodies are rebuilt from allowlists, and the number of objects a task holds is capped.
- An image pull can't import, and can't name a registry on the host's loopback or by IP address.

What it doesn't protect against is under [Residuals](#residuals).

#### Authorization boundary

Every rule below is built.

#### Ownership `[confirmed]`

**Containers.** A task owns the one row its scope is anchored to, its depth-0 container's, while that row isn't `reaped`, and that row's children. The task id alone doesn't decide it: teardown's salvage containers carry it too, and one of those mounts the PAT.

**Networks and volumes.** A task owns the `created` rows with its task id and this process's instance. For a volume the inspected labels must also match the row, since a volume name can be reused.

- Ownership is read from the store on every request. Labels are only the mirror.
- **A ref is resolved through the daemon and rewritten to the full id**, so a rename between the check and the forward can't redirect it. A volume is inspected by name. The default `bridge` network is recognised by its resolved id, not its name, because testcontainers passes the id.
- **A ref from a request body is checked before it goes into a lookup's path**: one with an empty, `.` or `..` segment is refused, since canonicalising the client's path doesn't cover it. A container ref may first lose one leading slash, a network ref must be well-formed text, and an image ref must also pass the image character check.
- **An object the task doesn't own gets the daemon's own 404**, as a missing one does: a sibling's, Cogmo's, an ambiguous id prefix.
- A 404 moves a live row only for a ref that is exactly its id: a network's or volume's to `gone` in any ownership check, a container's to `exited` only in the check of its `DELETE`. A volume's id is its name. A container's or network's name, or a prefix, moves nothing.
- With no anchor yet, or its row gone, a request that needs one is `unavailable`. A volume inspect, `DELETE` or list and a network `DELETE` need none.
- **Exec ids** are those created through this socket, kept in memory, at most 4096. So a task can't start or resize an exec Cogmo runs in its container, though an inspect lists it.

#### Caps and cost `[confirmed]`

| Objects | Cap per task | What counts |
|-|-|-|
| children | 16 | live rows (`starting`, `running`) and creates in flight. At the cap, each child is inspected and one the daemon has lost frees its place. One that exited but wasn't removed still counts: marked `exited`, a restart would run it under a row neither the cap nor the TTL pass sees |
| networks | 8 | `created` rows and creates in flight. At the cap the daemon is listed, and a row it doesn't have moves to `gone` |
| volumes | 8 | the same, with no reconcile at the cap. A create naming a volume the task already has counts zero, since compose re-runs `up` that way. A stale row keeps its place until a request names it, its TTL or the cascade |
| distinct volumes per container create | 16 | bounds the locks and inspects it makes |

The count and the admission are one synchronous step, so only a create whose store read raced another's insert can land past the cap, by one. A reconcile's daemon calls are cut at 5 s, and one that doesn't answer counts the object as live.

Most routes cost one store read and one daemon lookup; creates, connects and the network reads a few more. The create policy reads the daemon's platform and rootless mode once per process, and again after a failed read; a client's own `GET /version` or `GET /info` is forwarded each time.

#### The forwarded request `[confirmed]`

The proxy never forwards the client's URL. It forwards the canonical path it classified, with refs rewritten to full ids, and the parsed and re-serialised query. A create, exec create, connect or disconnect body goes as the re-serialised value the checks ran on; a pull, `start`, `restart` and every `DELETE` go with none, the client's being drained; an upgrade's is read whole, up to 1 MiB, and sent unchanged; any other, such as a `PUT /archive` tar, is streamed as sent.

- **The path** is decoded once, cleaned at least as strictly as the daemon's router does it (`..`, `.`, empty segments and `\`), and re-encoded, so the daemon routes the path that was checked. Anything outside printable ASCII, a fragment or a bad escape is `malformed`.
- **API versions** below 1.44 are denied. A request with no prefix gets the daemon's own version, so the floor depends on the daemon's. `[residual]` Nothing checks that the daemon is API 1.44 or later (Docker 25), which the body rules assume.
- **`POST /containers/create`** keeps the query keys `name` and `platform`. docker-modem copies every option into the query, and the daemon reads only those two.
- **`POST /images/create`** needs `fromImage`, keeps `tag` and `platform`, and denies `fromSrc`, `repo`, `message` and `changes`. **The body is dropped:** the daemon reads this route's parameters from a form body first, so one could turn a pull into an import, and an import could replace the image the next task runs.
- **Rebuilt bodies** go as `application/json`, so no parameter is read from a form. An integer above 2^53 is `malformed` rather than rounded.
- **Hop-by-hop headers** are stripped both ways, with every header `Connection` names except the framing ones, and Node re-frames both bodies. A chunked body stays chunked: sent unframed, the daemon would read it as the next request.

**Rejections** are one sealed union (`ProxyRejection`, `rejection.ts`), mapped to a status once:

| Kind | Status | When |
|-|-|-|
| `not_found` | 404 | unknown, unowned or gone, in the daemon's wording; an image the daemon lacks |
| `denied` | 403 | a route, query key, field, cap or upgrade that isn't allowed, named in the answer; a volume that turned out to be someone else's |
| `malformed` | 400 | a target, body or key that can't be read safely. A body that isn't JSON is never quoted, in the answer or the log: it can hold a secret |
| `too_large`, `headers_too_large` | 413, 431 | a buffered body over 1 MiB; 100 headers, or 16 KiB of them |
| `expectation_failed` | 417 | an upgrade with `Expect`, on which client and proxy would wait for each other |
| `unavailable` | 503 | a store read or daemon lookup failed, the task has no live container or is being torn down, or a volume name stayed locked for 5 s. The client may retry |
| `daemon_failed` | 502 | the daemon's answer was lost, unreadable, late (a create after 60 s, a network's or volume's `DELETE` after 30 s) or too large (16 MiB; a create's 201, 1 MiB) |
| `record_failed` | 500 | the daemon answered 201 and the write of the row wasn't confirmed, though it may have committed. The proxy tries to remove a container, a network or an unnamed volume, and keeps a named one |

#### Route table `[confirmed]`

The first matching row wins. Patterns mirror the daemon's router, where a name may hold `/`. So deleting a checkpoint needs a deny rule of its own ahead of the container `DELETE`, whose pattern would match it.

| Class | Routes | Rule |
|-|-|-|
| Meta | `/_ping`, `/version`, `/info` | forwarded |
| Create | `POST /containers/create` | [create policy](#create-policy-confirmed) |
| Read | a container's `/json`, `/top`, `/logs`, `/stats`, `/changes`, `/export`; `GET`/`HEAD /archive`; `POST /wait`, `/resize` | owned |
| Write | `PUT /containers/{id}/archive` | a child only. The daemon extracts as container root with the tar's modes, and the task's own `/workspace` is a host bind, so a write there could plant setuid files in the host's worktree |
| Lifecycle | `/start`, `/stop`, `/restart`, `/kill`, `/pause`, `/unpause`, `/rename`; `DELETE` | a child only; the task's own container is Cogmo's. Below |
| Exec | `POST /containers/{id}/exec`; `/exec/{id}/start`, `/resize`, `/json` | owned, under the [exec policy](#exec-policy-confirmed); the rest need an id created through this socket |
| Attach | `POST /attach`, `GET /attach/ws` | owned |
| Lists | `GET /containers/json`, `/networks`, `/volumes` | the answer is cut to owned objects, and `bridge` |
| Events | `GET /events` | only events of the task's own container and its children, told by `cogmo.parent`, which a task can't forge. Network and volume events, and lines over 4 MiB, are dropped |
| Images | list, inspect, history, `/distribution/{name}/json`; `POST /images/create` | forwarded: images are shared and hold no task state. A pull or a distribution lookup is denied when its registry is a loopback name, any numeric form of an IP address, or over 255 characters: the daemon trusts loopback registries without TLS |
| Networks | `POST /networks/create`; `GET`, `DELETE`; `/connect`, `/disconnect` | owned, or `bridge` for all but `DELETE`: testcontainers reads its gateway and attaches its port forwarder. The container named must be owned too. A connect may set `Aliases` only, a disconnect `Force`. The `Containers` map in every answer is cut to owned ones |
| Volumes | `POST /volumes/create`; `GET`, `DELETE` | owned, under the [name lock](#volume-name-lock) |
| Denied | swarm, services, tasks, secrets, configs, plugins, `/build`, `/session`, `/grpc`, `/auth`, `/commit`, `/system/df`, every prune, container update, checkpoints, and deleting, tagging, pushing, saving or loading an image | |

**Lifecycle rules**

- A `start` with a body other than nothing, `null` or `{}` is denied: a body is a pre-1.24 `HostConfig`. A `restart` goes with no body.
- `start` keeps the query key `detachKeys`, `restart` and `stop` `t` and `signal`, `kill` `signal`. The rest are dropped: a start's undocumented `checkpoint-dir` would restore from a host path.
- A `DELETE` always goes with `v=true`, so its anonymous volumes go too. One whose `link` is true is denied, since the daemon would remove a link and leave the container.

#### Create policy `[confirmed]`

The proxy builds a new body rather than patching the one it got (`create-policy.ts`, allowlists in `body-schemas.ts`):

1. Keys are read as the daemon's Go decoder reads them, case-insensitively. A non-ASCII key, two keys that differ only in case, or `__proto__`, `constructor` or `prototype` is `malformed` (in a map of data, `__proto__` alone), so no key reaches a field the proxy didn't read.
2. **A field off the allowlist is dropped when it is zero and denied otherwise**, so a field from a newer API stays closed until listed. Zero is `null`, `false`, `0`, `""`, an empty list, or a struct of zeros; the Docker CLI sends every field, mostly zero. `MaskedPaths` and `ReadonlyPaths` are denied even when empty: `[]` unmasks every path.
3. An allowlisted field is kept as sent. Maps whose keys are data keep every entry.

| Field | Rule |
|-|-|
| `Image` | inspected, and forwarded as the inspected id, so the image that was checked is the one that runs. A `platform` must be the daemon's own |
| `Cmd`, `Entrypoint`, `Env`, `WorkingDir`, `User`, hostnames, `ExposedPorts`, `Healthcheck`, stop settings, `Shell`, stdio flags, `NetworkDisabled`, anonymous `Volumes` | allowed |
| `Labels` | `cogmo.*` keys are dropped in any case, and Cogmo's own injected |
| `Memory`, `PidsLimit`, CPUs (`NanoCpus`, or `CpuQuota` over `CpuPeriod`) | absent or 0: the task's limit. Negative, which means unlimited, or above the limit: denied. Both CPU forms: denied. A task whose own limit is under one nano-CPU can't be registered, since 0 means unlimited |
| `MemorySwap` | equal to `Memory`. `ShmSize`: at most `Memory`. `OomScoreAdj`: 0 or more |
| `MemoryReservation`, `MemorySwappiness`, `CpuShares`, cpusets | allowed |
| `Ulimits` | `nofile`, `nproc` |
| `CapAdd` | `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `NET_BIND_SERVICE`, `SETGID`, `SETUID`, `SYS_CHROOT`, `IPC_LOCK`. Docker's default set less five, which postgres and sshd images need to drop from root, plus what Vault's testcontainer adds. Not `SYS_NICE`: real-time scheduling escapes the CPU quota |
| `CapDrop` | rebuilt as `ALL`, with the effective set added back; a drop of `ALL` keeps only the adds. The caller's own drops stay in the list beside `ALL`, so the daemon still validates them. A name the daemon doesn't know is denied, since the rebuild would hide it |
| `SecurityOpt` | always `["no-new-privileges"]`. The caller may send that, `no-new-privileges:true` or `no-new-privileges=true`; any other entry is denied |
| `GroupAdd`, `Init`, `ReadonlyRootfs`, `AutoRemove`, `ExtraHosts`, DNS settings, `ConsoleSize` | allowed |
| `RestartPolicy` | none, or `on-failure` |
| `IpcMode`, `CgroupnsMode` | private forms, and `shareable` or `none` for IPC |
| `NetworkMode`, `EndpointsConfig` | the default, `bridge`, `none`, or an owned network, rewritten to its id. `host` and `container:` are denied. An endpoint may set `Aliases` only. Two keys that name one network (`default`, `bridge` and the bridge's id are one) are `malformed` |
| `PortBindings` | a random `HostPort` only. `HostIp` becomes the bridge gateway on a rootful daemon, and `127.0.0.1` on a rootless one, where RootlessKit listens in the host's namespace, so a port isn't published on the host's other interfaces |
| `Tmpfs`, tmpfs `Mounts` | allowed |
| `Binds`, volume `Mounts` | an **owned volume that exists**. A bind's modes are `rw`, `ro` and `nocopy`; a volume mount may set `Target`, `ReadOnly`, `NoCopy` and `Subpath`. A host path, any other mode or mount type, a driver's options, or a `Subpath` that leaves the volume is denied. A source the task neither has a row of nor is creating is a 404 before the cap and the locks, so a create locks only its own task's names. So `docker run -v newname:/data`, which relies on the daemon to create the volume, is a 404 by design; compose and testcontainers create theirs first |
| `Runtime`, `CgroupParent` | overwritten |
| everything else, `Privileged`, `Devices`, `VolumesFrom`, `PidMode`, `UsernsMode`, `Sysctls` and `LogConfig` among them | denied when non-zero |

#### Exec policy `[confirmed]`

Rebuilt the same way. Allowed: `Cmd`, `Env`, `WorkingDir`, `User`, `Tty`, the attach flags, `DetachKeys`, `ConsoleSize`, `Detach`. `Privileged` is denied. **On the task's own container any non-empty `User` is denied**, so the exec runs as the container's user: the proxy can't tell what a name resolves to inside it.

#### Network and volume policy `[confirmed]`

Both bodies are rebuilt under the create policy's rules: a field off the allowlist is dropped when zero and denied otherwise, and `cogmo.*` labels are replaced by Cogmo's own.

- **A network** may set `Name`, `Labels` and `Internal`, and turn either IP family off. The driver is `bridge` and `IPAM` the default: driver options and custom subnets reach host interfaces and routes. A name that reads as a network id or its prefix (lower-case hex, `db` and `cafe` included) is denied, since the daemon would let it shadow another network.
- **A volume** may set `Name` and `Labels`. The driver is `local` with no options, since `o=bind` is a host mount. Names that start with `cogmo-`, and the configured skills venv volume, are Cogmo's and denied.
- **A volume create can return a volume that already existed**, with its old labels. So a 201 without this task's label is someone else's: `denied`, no row, and nothing removed. One labelled with this task and an older instance is `unavailable` until that instance's volume is reaped.

#### Upgraded streams `[confirmed]`

Raw bytes flow only on a stream route, only to that route's protocol (`tcp` for exec start and attach, `websocket` for `/attach/ws`), and only once its checks have passed. The daemon switches exec start and attach whatever `Upgrade` it is sent, so this check is the only one, and a list or a version is denied. An upgrade anywhere else is denied, and one with a chunked body is `malformed`.

- **Every byte the client sends after the upgrade's body is held until the daemon has answered `101`.** The daemon answers a refused exec start and goes on to parse the next request on the connection, so an unheld byte could smuggle a request past the checks. The forward also carries `Connection: close`, which ends the daemon's side on a refusal. A `101` that Node doesn't recognise as a protocol switch (no `Connection: Upgrade`) releases nothing and gets 502.
- A refusal is read whole, up to 16 MiB, relayed with its length (but for a 204 or 304), and both connections end, after up to 500 ms of draining so the client sees the answer rather than a reset. Once the write of it begins, 5 s without progress drops the client, a timer that input from the client resets, and 60 s ends it in any case. Neither bounds reading a refusal the daemon sends unframed, which lasts until the daemon closes or the task is torn down.
- Sockets are half-open: a client that ends its side after the `101`, as `docker exec -i` does, still reads the output.
- A streamed answer's status and headers go out before its body: `docker run` waits for a `wait`'s headers before it starts the container.
- Any other request, a stream without `Upgrade` included, goes through `http.request`, so a request pipelined behind it is classified on its own.
- An upgrade pipelined behind a request still being answered closes the connection with nothing written.
- A client that has gone by the time its checks pass gets nothing sent; an upgrade whose client only ended its side still goes, since that is how a half-open one looks. One that goes later cuts the daemon's request off, except where a row must follow the answer: creates, a child's `start`, `restart` and `DELETE`, and a network's or volume's `DELETE`.

#### Child containers `[confirmed]`

**Create.** On the daemon's 201 the proxy inserts the child's row in `starting`, then answers, so every later request finds the row that owns it. The row copies the task's lineage and TTL and records the effective limits.

- A failed insert is answered `record_failed` at once and the container removed in the background.
- Once sent, a create is bound to neither the client's connection nor the task's abort, only to teardown's cut-off and to 60 s from its send, its insert included. That is inside the orphan pass's 2-minute grace, so no create answers 201 for a container the pass has removed.
- Before that, its volume checks run after its admission, under the volumes' name locks, and end with nothing sent when the client goes, the task is torn down or 30 s pass.

**`start` and `restart`** move the row to `running`, and **`DELETE`** to `exited`, on the daemon's status line, whether or not the body arrives. A failed write is logged and the daemon's answer relayed. A start whose row a reap finished meanwhile has its container killed, and is answered 404.

**Networks and volumes** are admitted, recorded and cut off the same way. A network whose insert failed is removed. **A named volume never is**, since its 201 may name one the task already had. An unnamed one, whose name the client never learned, is discarded once its insert has settled, under its name's lock and only if its labels are this task's. Until then no route shows it, unless a named create of that name returns it first, which keeps it. The request keeps its admission until the insert and any discard have settled, even past a cut-off. A name that is busy or a discard that fails leaves the volume to the orphan pass, the TTL or the cascade.

#### Teardown order `[confirmed]`

`unregisterTask` (`task-sockets.ts`):

1. Retires the socket: new requests on open connections, and creates not yet admitted, are `unavailable`. The state is the socket's, not the task's, so a task registered again gets a new socket and the old connections stay dead.
2. Stops accepting connections.
3. Waits up to 30 s for the admitted creates, so each has its row before the cascade lists rows.
4. Aborts every connection and any create still in flight, which gets no answer. What such a create had made before its 201 has no row, and is the orphan pass's.

A second call joins the first. `close`, at shutdown, waits for no create.

The supervisor anchors a registration by the socket path it was given, so a slow create can't anchor, or release, a newer registration of the same task. A child gets no socket and can't mount one, since host binds and `VolumesFrom` are denied, so depth stays at 1. Registering a task that is already serving keeps its socket and its anchor and replaces the rest of the scope.

#### Which sessions get a socket `[confirmed]`

| Session | Docker socket |
|-|-|
| coding: plan, execute, and the verify suite of a repo with no install command | yes |
| coding: other verify sessions, teardown's salvage | no |
| every skills session | no, so a skill can't reach the daemon. Where the egress proxy is on, all but the deps reaper's have `network: "none"` and an [egress socket](skills-egress.md#session-socket) |

`TESTCONTAINERS_RYUK_DISABLED=true` is set in the sessions that run the repo's own code (plan, execute and verify's suite): Ryuk needs the socket as a host bind, and the cascade does its job.

#### Residuals

**Reach**

- **The network layer is outside the proxy.** Containers on the default bridge, of every task and of skills where the egress proxy is off, can reach each other's listening ports, and published ports on the gateway. Per-task networks are in `todo.md`.
- A registry name that resolves to loopback or a private address still reaches it (`127.0.0.1.nip.io`, the machine's own hostname), and so does a public registry's redirect or token `realm`. Only an allowlist closes this (`todo.md`).
- A pull can move a shared local tag, under every task that uses it.
- `GET /info` shows the host's kernel, CPU, memory, registry mirrors and container counts.
- Names leak existence: a taken container or network name gets the daemon's 409 with the holder's id, a foreign volume's `denied`.
- Two tasks that bring up the same compose project collide on its network name: the second gets a 404, then a 409. Another project name avoids it.

**Limits**

- There is no aggregate cap: 16 children can use 16 times the task's budget ([cgroup parent](#hierarchical-enforcement-via-cgroup-parent-confirmed)). Nothing caps the images a task pulls, or its disk.
- A network create cut off before its 201 frees its place while the daemon may still make the network, so a task can hold more than 8 until the orphan pass.
- 8 networks per task can still exhaust a small default address pool for everyone.
- Anonymous volumes aren't counted, have no labels, and go only with their container.
- A task past 4096 execs can't start its oldest, and nothing caps the daemon's exec records.

**What doesn't work in a task**

- Under `no-new-privileges` `sudo` gains nothing, so a task on `cogmo/devbase` can't install system packages ([coding-delegation.md](coding-delegation.md)).
- The socket is bound with the process umask, so a task that runs as a non-root user, as `cogmo/devbase` does, probably can't connect to it (`todo.md`).
- On a rootless daemon a task can't reach a child's published port, which is what testcontainers connects to; the child's own address and port work (`todo.md`).
- A child has no `NET_RAW` or `SETFCAP`: `ping` can fail, `setcap` does, and Vault's testcontainer needs `SKIP_SETCAP=true`.
- Two live sessions with a socket for one task are unsupported: the later anchor wins.

**Crashes and stalls**

- The proxy's store calls have no deadline, so a wedged one holds its create or `DELETE`, its place under the cap, and the volume names it has locked (`todo.md`).
- Nothing bounds the wait for the daemon's answer to an upgrade but the task's teardown, and a client that ends its side meanwhile isn't noticed until that answer.
- A crashed process can leave a socket file behind, bound to nothing (`todo.md`).
- Removing a network by id isn't conditional on the id: one that vanishes between lookup and removal, with another created under a name equal to it, would lose the other. The name rule closes this for networks tasks create.
- A container create cut off before its 201 releases its volumes' locks while the daemon may still act on it, so a volume removed in that moment can come back unlabelled and unmanaged.
- **One daemon serves one database.** The orphan pass takes any `cogmo.managed` object of an instance it doesn't know for an orphan, another deployment's included.
- The task's home volume has no labels and no row, so no pass and no cascade removes it. A network or volume with no Cogmo label is never collected.

#### Builds `[confirmed]`

Denied. The proxy could carry BuildKit's gRPC as bytes, but a policy on what a build does (its `FROM` registries, what a `RUN` mounts) means parsing that session. Deferred until a task needs builds.

**Tests** replay recorded requests of the Docker CLI, compose and testcontainers (`src/test/docker-*`, `src/test/testcontainers-*`) against a fake daemon, and check which lookups or forwards reached it. A create of another task's volume is refused from the daemon's answer, so that one does reach it. `supervisor.integration.test.ts` runs children, networks, volumes and capabilities on a real daemon.

### Reaper `[confirmed]`

The Temporal cron `sandbox-reaper`, every minute, one attempt, `SKIP` on overlap. Where no sandbox is configured it reaps nothing.

1. **TTL:** this instance's live rows past `ttl_expires_at`, children first.
2. **Orphans:** every `cogmo.managed` object on the daemon whose instance isn't open, at once; and one of an open instance with no row, once it is **2 minutes** old. That grace covers the gap between a create and its row. The pass also removes a closed instance's egress socket directory, and leaves alone one with no row in this database.
3. **Stale rows:** this instance's live rows whose container the daemon no longer lists move to `exited`.

Networks and volumes are reaped by the first two passes, after the containers, so endpoints and mounts are gone first. `[residual]` `ttl_expires_at` is fixed at the create and nothing extends it, so the TTL pass would end a session that outlived it while still working. A coding session's is set past the longest its work may take, plus `CODING_TASK_IDLE_TTL_MINUTES` (20); a salvage container's is 15 minutes. A skills session's is set past its own wall clock, less what an image pull took on the paths that compute it first.

**The cascade** (`deleteByTaskId`) isn't on the cron: it reaps the task's recorded objects when the task's run releases it.

Every daemon call of the passes, reconcile and the cascade is cut at 30 s and then counts as a failure, so a wedged daemon can't stall them.

### Lifecycle `[confirmed]`

**`create`**

1. With `dockerSocket: true`, the proxy registers a socket, whose scope has no anchor yet.
2. The daemon creates the container, with the socket as a `Mounts` bind: a missing source fails the create, where `Binds` would make a directory.
3. Its row is inserted in `starting`. On failure the container is removed.
4. The scope is anchored to the row. If the registration was torn down meanwhile, the container is reaped and `create` throws.
5. The daemon starts it, and the row moves to `running`. On failure it is reaped (`start_failed`).

An `egressSocket` is listening before step 1 and is removed after the container. One lost while the container is being created reaps it (`cascade`); one lost later tears the whole task down.

**`deleteByTaskId`**

1. The proxy's [teardown](#teardown-order-confirmed). A failure is logged and the cascade goes on.
2. Every row of the task that isn't `reaped`, whichever instance wrote it, children first; then its networks and volumes.
3. A container the daemon says is already being removed (409) is inspected every 500 ms for up to 20 s. One not confirmed gone keeps its live row and rejects the call.
4. A container the daemon refuses to remove ends the containers' part. The networks and volumes are reaped all the same, and then the call rejects.
5. A failed read of the task's network rows or volume rows still lets the other kind be reaped, and then the call rejects. One network or volume that can't be removed is logged and keeps its row for a later pass; the call does not reject for it, so it can resolve with one still there.

The [cutover's re-arm](coding-delegation.md#cutover-re-arm) passes a fence, checked before each effect (`teardown-fence.ts`).

### Container state machine `[confirmed]`

**Unit:** a `containers` row.

| State | Meaning |
|-|-|
| `starting` | the daemon has the container; `start` hasn't completed |
| `running` | it has |
| `exited` | the daemon no longer has it, and no reap removed it |
| `reaped` | Cogmo removed it; `reaped_reason` says why. Terminal |

| From | To | By | Guard |
|-|-|-|-|
| — | `starting` | `create`; the proxy's create, after the daemon's 201 | `docker_id` is unique |
| `starting` | `running` | `create`; the proxy's `start` (204, 304) or `restart` | `status = 'starting'` |
| `starting`, `running` | `exited` | the stale pass; the proxy's `DELETE` (204, 404); the child cap's reconcile; the late row of a create that was cut off | the status that was read, and for the proxy's writes once more from `running` if a start moved it |
| any but `reaped` | `reaped` | `create` (`start_failed`, `cascade`), the TTL pass, the cascade, the orphan pass (`dead_instance`), boot (`crash_reconcile`) | `status <> 'reaped'` |

- **A reap removes the daemon's object first**, with its anonymous volumes, and only then moves the row. So its guard is any live status: a row another path moved meanwhile must still land on `reaped`.
- **A 409 leaves the row** for whichever path then sees the container gone.
- Each transition returns `transitioned` or `stale`, and `stale` is expected: another path finished the row first, and its reason and time stand.
- The first writer's reason stands. `exited` doesn't record its cause; it is logged (`todo.md`).

**Failure modes**

| Crash point or race | What follows, or the residual |
|-|-|
| The insert fails after the daemon's create | the container is removed; if that fails, the orphan pass does it after the grace |
| The process dies between the create and the insert, or mid-`start` | the next boot's reconcile removes it, or the orphan pass once that instance's row is closed |
| A tick lists a container between its create and its insert | the grace skips it |
| `start` throws and the removal fails | `[residual]` the row stays `starting` until its TTL |
| A reap or the stale pass finished the row while `create` was starting the container | `create` removes it and throws. `[residual]` If the daemon refuses, it runs under a terminal row that every pass skips until the instance's row closes. For a child's `start` or `restart`, only a `reaped` row is removed this way, with a 404; one already `running` or `exited` keeps the daemon's success |
| A reap lands just after `starting → running` | the session is handed back over a removed container, and its first exec fails the task |
| The daemon refuses a removal, or doesn't answer | the row keeps its status. A pass retries on the next tick; a cascade rejects, and `[residual]` the container stays until its TTL or the task's next cascade |
| The process dies between a removal and its transition | on a live instance the next tick settles the row. `[residual]` A dead instance's row stays live-looking until the task's next `deleteByTaskId`, and until then a child's counts toward its task's cap. A 409 at reconcile or the orphan pass leaves the same |
| The daemon's listing fails | in a tick, the containers' orphan pass and the stale pass are skipped, since an empty list would look like "all gone"; the rest runs. At boot, a failed container listing reaps nothing and leaves the instances open for the next boot; a failed network or volume listing skips that kind, the instances still close, and the orphan pass takes what is left |
| **A second live process shares the database** | invariant: **one `cogmo serve` per database**. Reconcile takes every other open instance for a crashed one, so an overlapping serve or `cogmo skills` command loses its containers, and every one it creates afterwards goes at the next tick (`todo.md`) |
| The task's own container goes while children live | they are reaped with the task, by their shared `root_task_id` and TTL |

For a child's create through the proxy:

| Crash point or race | What follows, or the residual |
|-|-|
| The insert commits and its acknowledgement is lost | the container is removed and the next tick settles the row. `[residual]` If that removal is refused too, a never-started container lives until its TTL |
| The daemon's answer is lost, names no container, or takes over 60 s | 502; what the daemon made is rowless, for the orphan pass |
| The deadline passes, or teardown cuts it off, after the 201 | the container is removed in the background, and a row that commits late moves to `exited` once it is gone. `[residual]` If the daemon refuses, the row stays `starting` until the cascade or its TTL |
| The client goes after the send | the child is created and recorded, and lives until the cascade |
| The answer to a `start`, `restart` or `DELETE` is cut off after its status | the row follows the status; the client gets 502 |
| `start` succeeds and its write fails | the row says `starting`, which every reap covers |
| `DELETE` succeeds and its write fails | the next tick's stale pass |

### Network and volume state machine `[confirmed]`

**Unit:** a `sandbox_objects` row, a network's or a volume's, `created` then `reaped`. A network's id is never reused; a volume's name can be.

| From | To | By (reason) |
|-|-|-|
| — | `created` | the proxy's create, after a 201; a volume's labels must name this task and instance |
| `created` | `reaped` | the proxy's `DELETE`: 204 (`removed_by_task`), 404 (`gone`) |
| `created` | `reaped` | an ownership inspect's 404 for the row's exact id, the network cap's reconcile, or the discard of an unnamed volume (`gone`) |
| `created` | `reaped` | a volume create, or a reap, that finds the name now holds another task's or instance's volume (`superseded`) |
| `created` | `reaped` | the TTL pass, cascade, orphan pass and reconcile, under their own reasons; `gone` when the network, or a listed volume, is already gone |

Every guard is `status = 'created'`, and a second writer is `stale`.

- **`insertOrSupersedeVolume`** writes through `ON CONFLICT` on the partial index and returns `inserted`, `existing`, `superseded` (the old row reaped and the new inserted in one transaction), `foreign` or `other_instance`; the last two write nothing. The conflict target repeats the index's predicate as a literal (`CREATED_VOLUME` in `sandbox/store/schema.ts`), or Postgres can't infer the index under a generic plan. The conflict arm holds the row's lock until the commit, so a stale supersede is an invariant violation, and throws.
- **`reapNetwork`** looks the network up by its exact id first, since a removal by id could hit another network named so.
- **`reapVolume`** inspects first and removes only a volume whose labels match the row. A mismatch is `superseded`, with nothing removed.
- **In use** (a network's 403, a volume's 409) leaves the row for the next tick, or after a cascade for the TTL pass.

#### Volume name lock

A FIFO mutex per volume name, in memory, around every path that reads what a name holds and then writes on it. The proxy and the reaper share one process, so it covers both. Networks need none.

| Holder | From … to |
|-|-|
| a named volume create | its cap read, to its insert's settling |
| a `DELETE`, or an inspect whose 404 may write `gone` | the inspect, to the write |
| a container create | on each of its volumes, in name order: the row re-read and inspect, to the create's answer |
| an unnamed create's discard | the row re-read, to the transition |
| every reap of a volume | the row re-read, to the transition |

- A proxy request waits at most 5 s for a name, then answers `unavailable`. The TTL and orphan passes and reconcile try one for 5 s and leave a busy one to a later pass; the cascade waits without a bound.
- After taking the lock a reaper path reads the row again and inspects the volume again. **A volume found by listing (`reapListedVolume`) may have been replaced while the pass waited for the lock**, so the pass leaves it alone if it is no longer managed or no longer carries the instance the listing showed, and removes it only if it still qualifies.
- Every daemon call under the lock is bounded: an inspect 5 s, a `DELETE` or a reaper's call 30 s, a create 60 s. `[residual]` A store call isn't, so one that hangs stalls its names, and no others.

| Crash point or race | What follows, or the residual |
|-|-|
| Two creates of one name | the second gets `existing`. Without the lock the store converges too: the loser raises `40001`, and its retry lands on the winner's row |
| A `DELETE` or a reap races a create that would adopt the row | the lock orders them. Without it the create could answer 201 for a volume that is then removed |
| A `DELETE`'s write is lost, and another task then creates the name | that create supersedes the old row |
| A task resumed on a new instance recreates a name | `unavailable` until the old instance's volume is reaped |
| A network's insert fails, or it is cut off after its 201 | the proxy tries to remove the network. If that works, a row that commits late moves to `gone` at the next inspect by its full id, create at the cap or reap; if the daemon refuses, the row counts toward the cap until the network is removed |
| A named volume's insert fails or is cut off | nothing is removed: the orphan pass takes a rowless one, and a late row is correct. `[residual]` One that commits after the cascade stands until its TTL |
| Crash between the remove and the transition | on a live instance the row stands, counting toward the cap, until a request names it, the network cap's reconcile, the TTL pass or the cascade. `[residual]` A dead instance's row stays `created` until the task's next cascade or a create of the same name (`todo.md`) |
| A name an owned row records now holds another task's volume | requests for it get a 404, and the row counts toward the cap until a create or a reap supersedes it, the orphan pass's look at the replacement included |
| The daemon answers an inspect with another volume's name | `[residual]` every pass logs and retries, indefinitely |

### Crash Recovery `[confirmed]`

Boot inserts this run's `cogmo_instances` row before any sandbox operation, since every label and orphan verdict relies on it. Then, in the background, `reconcileCrashedInstances`:

1. removes every container, network and volume labelled with another open instance of this database, and moves its row to `reaped` (`crash_reconcile`);
2. closes those instance rows, even where a removal failed, so the orphan pass retries it, and removes their egress socket directories.

What a gracefully stopped instance left is the orphan pass's.

The proxy is in the same process, so this covers its crash too.

### Networks, Volumes, Images `[confirmed]`

A task's networks and volumes go with its cascade, as after a `docker compose up`. Images are shared and never reaped. `[proposed]` An image job would prune dangling images and evict by age, on a disk budget.

#### Cache volume scoping

`[proposed]` None is built: a coding session's one named volume is its home. Package caches would be scoped by who checks their integrity:

| Cache | Scope | Why |
|-|-|-|
| npm, cargo registry, Go modules | global, `cogmo-cache-<kind>` | the ecosystem checks a lockfile's hash on read, so a forged artifact is refused |
| pip | per repo | wheels usually aren't pinned by hash, so one task could plant a wheel for the next |
| build caches (Go build, `target/`, Bazel) | per repo | unsigned output; poisoning is a real attack, and repos would share almost no hits |
| `node_modules`, `.venv` | never across tasks | they live in the worktree |

Per-repo caches go when the repo is deregistered, and global ones under the image job's budget.

### Resource Accounting `[proposed]`

Per task: CPU-seconds, memory-seconds, disk and network bytes, polled from Docker's stats, summed over its containers and written to `coding_tasks.resource_usage`, for reports rather than enforcement. Today that column gets tokens, cost and the sandbox's own times and limits.

#### Hierarchical enforcement via cgroup parent `[confirmed]`

Siblings are separate cgroups, so a task's children don't share its limit. Every container of a task is therefore placed in one systemd slice, `cogmo-task-<uuid without dashes>.slice`, which Docker creates and systemd removes when empty.

`[proposed]` **Limits on the slice itself**, which would make the task's budget a hard ceiling with no bookkeeping in the proxy. It needs `Delegate=yes` on Cogmo's unit, or root, which is a regression. The trigger is a task whose children routinely take the whole budget. Hosts without systemd are out of scope.

### Deployment Topology `[proposed]`

`[confirmed]` The proxy is a module of `cogmo serve`: no IPC, and a crash of either ends both. A restart cuts off a running coding session, which fails its task.

**An extracted sidecar**, `cogmo sandbox-proxy` in the same image, would hold the daemon socket, so `serve` has no access to it. It is for when a crash in the process first disrupts a live task. State stays in Postgres, and lifecycle calls go over a tRPC router that mirrors the supervisor, on `SANDBOX_PROXY_LISTEN`: a Unix socket by default, guarded by its file permissions, or TCP on loopback, which trusts every process of the host. Across hosts the deployer supplies mTLS or an authenticating reverse proxy. It would have to rebuild its socket map from the live rows at boot, and the volume name lock would have to span both processes.

## Daytona Removal

### Decision `[confirmed]`

Local-Docker is the only backend. Daytona, a managed cloud, was removed in 3.0.0:

- It covered part of the workload: the skills container tier never ran there.
- The proxy, the cgroup parent, the reaper and the lineage tables didn't apply to it.
- A task lost its worktree, home and caches between stages.
- The repo's code, the PAT and the signing key sat with a third party. The [worker split](#worker-split-proposed) is the way to run untrusted work off the core host.
- Its SDK held back other dependencies.

Another managed provider (E2B, Fly Machines, Modal) has the same gaps. One long-lived sandbox per task would have narrowed the latency alone.

### Stored shapes `[confirmed]`

Values nothing writes any more, which stay in their schemas so that old rows parse:

| Shape | Where |
|-|-|
| `{ type: "git-remote", … }` | `coding_tasks.worktree_assignment`. Teardown answers `no_host_worktree`; anything else that meets it throws |
| `sandbox.backend: "daytona"` | `coding_tasks.resource_usage`, a free string |
| `not_run: no_offline_session` | a skill deploy's `tests` record |
| `disk_bytes` | `containers.resource_limits`, dropped on read |
| the `daytona_api_key` secret | `secrets`; the sandbox doesn't read it, and nothing deletes it, since a provider of that name could have stored its key there |

### Operator upgrade `[confirmed]`

A 2.x deployment upgrades straight to the current release, and one that ran on Daytona is refused at the start, before any migration or other boot write, so the old release can start again on the same data:

- **`SANDBOX_BACKEND=daytona`** fails env validation (`backend-config.ts`), in `serve`, in every command that loads the environment, and in `cogmo seed`. It never falls back to Local-Docker.
- **An unfinished task with a `git-remote` assignment** is refused by `checkNoUnfinishedGitRemoteTasks`, which names the tasks. It runs under the bootstrap lock ahead of the migrations, at each place that migrates, and passes once `owed_events` exists, the major's first table. Without it the cutover's re-arm would carry over a parked task that nothing can run.

The steps and the cleanup at Daytona are in [deploy.md](../deploy.md).

### Failure modes `[confirmed]`

| Crash point or condition | What follows, or the residual |
|-|-|
| A crash after the probe | the next start probes again, or passes because the major's first migration has committed. Either is safe: only the old release writes such an assignment, and it is stopped |
| Two starts at once | each probes while it holds the bootstrap lock |
| The old release still runs when the new one starts | `[residual]` it can write a `git-remote` task after the probe. The re-arm fails it, or its run throws; one that neither reaches stays unfinished until `cogmo coding cancel` |
| The operator skips the cleanup | `[residual]` sandboxes, snapshots and the key stay at Daytona, and `cogmo/run/*` branches on the remotes |

## Reference Implementations

| Project | Read for |
|-|-|
| [openai-agents-python](https://github.com/openai/openai-agents-python/tree/main/src/agents/sandbox), [openai-agents-js](https://github.com/openai/openai-agents-js/tree/main/packages/agents-core/src/sandbox) | the client and session split, `resume()` |
| [buildkite/sockguard](https://github.com/buildkite/sockguard) | ownership labels, which endpoints to block |
| [CpuID/dockerd-ci-proxy](https://github.com/CpuID/dockerd-ci-proxy) | labels injected on create |
| [Tecnativa/docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy), [wollomatic/socket-proxy](https://github.com/wollomatic/socket-proxy) | allowlists by endpoint |
