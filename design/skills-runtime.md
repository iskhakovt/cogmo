# Skill runtime

How a skill's code runs: the two tiers, what isolates a task from the host and from the next task, and the pool that keeps containers warm. What a skill is, and how it is stored and invoked: [skills.md](skills.md). Where its traffic may go: [skills-egress.md](skills-egress.md).

## Wasm-tier boundary `[confirmed]`

Each wasm-tier task runs in a forked child process under Node's permission model, with no environment, no network, a Pyodide whose `js` module sees two timer functions and nothing else, a linear-memory cap, and an interrupt-then-kill stop. The host reads a skill's output only as frames over the IPC channel. `wasmHardened` is the build's claim that the seven layers below are in it, and no more.

Each layer closes a route the others leave open. `worker-wasm/host.test.ts` runs a skill against each route with every layer on. The layers can't be switched off, so a test shows the route closed, not which layer closed it, except the socket test (`pyodide_js.useNodeSockFS()`, then a loopback connect), which only the permission model stops.

1. **A forked child process per task** (`worker-wasm/child-entry.ts`, forked by `host.ts`), under `--permission` and `--disallow-code-generation-from-strings`.
   - It is granted `--allow-worker`, and `--allow-fs-read` for the Pyodide distribution, the package cache, the task's wheel directory and the entry's own directory. So `fetch` throws, `FS.mount(NODEFS)` reaches nothing outside the grant, and the `Function`-constructor path throws `EvalError`.
   - The child's main thread owns the IPC channel and the interrupt buffer. Pyodide runs on a worker thread (`pyodide-worker.ts`) spawned **without `execArgv`**, which is how it inherits the child's flags: an explicit `execArgv` drops the grants.
   - `--permission` denies the `process.binding("constants")` that Emscripten's boot calls, so the child shims it before Pyodide loads.
   - Emscripten side modules that define JS with `EM_JS` build it from strings at load, which the flags forbid. So register load-tests each native bundled package in the lockfile under them (`WasmProbe.probeBuiltins`) and rejects one that fails as `wasm_incompatible_dependency`; the author declares `tier: container`. **The probe fails open:** an unreadable Pyodide lockfile, a cache it can't fill or a probe that can't run is logged and lets this check pass. The schema import is a separate check.
   - The child exits when its IPC channel disconnects, so a dying host takes its children with it. It leads its own process group, recorded as below, since nothing else bounds an orphan.
   - Node documents that the permission model does not stop malicious code. It follows symlinks out of granted paths, so the host writes the wheel directory without links. Inherited file descriptors bypass it, so the child gets only the IPC channel and the host's stderr.
2. **`env: {}`** for the child and its worker thread. Pyodide's `os.environ` is empty too.
3. **Minimal `jsglobals`**: a frozen null-prototype object holding only `setTimeout` and `clearTimeout`, which `webloop` needs for the asyncio loop `ctx` calls await. `ctx` crosses through the registered `__cogmo_bridge__` module.
4. **No network from the start.** The host fetches everything the child installs, and the child only reads it.
   - Packages Pyodide bundles at the locked version come from a cache the host fills from Pyodide's CDN, micropip always among them. Each file's SHA-256 is checked against `pyodide-lock.json` before it is renamed into the cache, so no byte runs before its hash matches. Pyodide's own loader checks no integrity, so the host hashes the closure again before every run and refetches a mismatch; a file still wrong refuses the run (`builtin_integrity`).
   - Every other package is a pure-Python wheel the host fetches from PyPI and checks against `requirements.lock`, which micropip can't do itself. It goes to a directory keyed by the lockfile hash and the Pyodide version (`worker-wasm/wheel-cache.ts`), written without links, published by a rename, then made read-only, and reaped by the same rule ([Cache reachability](#cache-reachability)).
   - The child loads micropip, installs the wheels (`micropip.install("emfs:…", deps=False)`) and checks each one's installed version, then loads the other built-ins, so a pinned version of a package a built-in depends on is kept. Every cache hit makes the wheel directory read-only again, for a publisher that died between the rename and that step.
   - Before skill code runs, the child deletes `fetch`, `XMLHttpRequest` and `WebSocket` from its globals, so a hole in layer 1 still finds no network API.
   - Register resolves the packages for its schema import, so the first run downloads nothing. A wheel that fails its hash or has no pure build rejects the register as `wasm_dependency_unavailable`, a verdict on the lockfile; a network, prefetch or publish failure rejects it as `schema_import_unavailable`, for a retry. An invocation whose packages can't be made available is refused as `wasm_packages_unavailable` before its run row exists, so a retry under the same key runs the skill. A keyed replay of a finished run resolves nothing.
5. **Memory.** Before `loadPyodide`, the child patches `WebAssembly.Memory.prototype.grow` to throw past `resources.memory_mb`. Python sees a `MemoryError` and the interpreter survives. **This is not a hard ceiling:** the hook misses a WebAssembly `memory.grow` instruction and code that reaches the original method another way. The hard ceiling is a per-child cgroup, which needs the delegation [sandbox.md](sandbox.md#hierarchical-enforcement-via-cgroup-parent-confirmed-slice-naming--assignment--proposed-aggregate-budget-enforcement) defers. So `wasmHardened` claims none; a separate `wasmMemoryBounded` does, and is false until that cgroup exists. The gap costs availability, not a secret. Worker `resourceLimits` don't help, since they cap the JS heap and never ArrayBuffers (measured: a 64 MB limit, Pyodide at 3.2 GB), and neither does `RLIMIT_AS`, since V8 reserves guard regions far larger than the heap. A cap below Pyodide's boot heap (about 30 MiB) fails at the first growth.
6. **CPU.** At `wall_clock_s` the host sends the child an IPC message, since a `SharedArrayBuffer` can't cross `fork()`. The child's main thread writes the interrupt buffer, and after a grace window the host `SIGKILL`s the process group. A result that arrives after the interrupt is `wall_clock_exceeded` whatever it says, since a skill can catch `KeyboardInterrupt`.
7. **Lint**: `wasm-lint` rejects imports of `js`, `pyodide_js`, `pyodide.ffi`, `pyodide.code`, `pyodide.http` and `micropip`. It tells an honest author why; it is not a boundary.

**What it does not promise.** Nothing at the OS level separates the child from the server: no other uid, namespace or seccomp filter. An escape past layer 1 holds the server's privileges: its network, every file its user can read (the `_FILE` secrets included), and the server's own environment at `/proc/<pid>/environ`. File descriptors, recursion depth and timer churn are bounded only by the wall clock and the kill. Side channels between processes on one host are out of scope.

**Cost.** Fork to `ready` takes about 1.1 s, almost all of it Pyodide's boot; loading pydantic from the cache adds about 120 ms. The heap is 30 MiB bare and 36 MiB with pydantic, so the 128 MiB default leaves about 90 MiB to the skill.

### Process-group records

One file per child under `.wasm-children/` in the skills directory. The process that forked it (the owner) writes it before the handshake and deletes it when the child exits. It holds the kernel's boot id, and the pid and start time (`/proc/<pid>/stat`) of owner and child, since a pid alone can name a reused process. A record that can't be written kills the child and fails the run. Only `cogmo serve` reaps, at boot before the runner serves: a CLI must not touch the children of the serve beside it.

| The reap finds | It does |
|-|-|
| another boot id, a child pid gone or reused, an unreadable file | deletes the record, logging why |
| a live child whose owner is still running | nothing: the owner deletes it |
| a live child whose owner is gone | `SIGKILL` to the process group, then deletes the record |
| `/proc` unreadable for that record | leaves it for the next reap |
| a temporary file older than a minute | deletes it |

| Residual | |
|-|-|
| The owner dies between `fork` and the record, with the child wedged before it reads the channel | nothing bounds that child without the cgroup |
| The child's pid is reused between the check and the kill | an unrelated group is signalled. Node has no pidfd; the window is microseconds |
| A host without `/proc` (macOS) | the reap is skipped, and no wasm-tier skill runs, since no record can be written |

### Wasm pool `[proposed]`

Unbuilt (`todo.md`, S13): each invocation forks a child and boots Pyodide. The design is pre-booted **single-use** children, so module state, `sys.modules` and MEMFS never cross tasks. The pool keeps one idle child for the empty dependency set and one per recently used lockfile hash, within the `max` it shares with the container tier; a waiter of either tier takes the slot of the least recently used idle child, the empty set's last. Memory snapshots would cut boot from about 1 s to 115 ms, but `makeMemorySnapshot` is private API and a snapshot can't carry dependencies, so it waits for a public one.

## Warm pool `[confirmed]`

The container tier runs on a pool of reusable workers, so an invocation that finds a warm one skips the 1–2 s container start. The TypeScript host is `src/skills/worker-container/`; the Python runtime is the `cogmo_skills_runtime` package in `images/skills/`, baked into `cogmo-skills:<version>`.

| Piece | Responsibility |
|-|-|
| **Pool manager** (`ContainerWorkerPool`) | Leases idle workers, queues beyond `max`, replaces dead workers up to `min`, retires old ones. The shell around [Pool lifecycle](#pool-lifecycle-confirmed) |
| **Worker** (`ContainerSkillWorker`) | One container, reused across tasks and skills. Starts the supervisor once (`session.execStreaming`) and refuses it unless it announces the host's protocol version. `invoke()` returns when the task's processes are confirmed gone, or the worker dies |
| **Supervisor** (`supervisor.py`) | A long-lived process that holds the host channel and never reads it. Forks a relay per task, kills what the task leaves, empties what it wrote, then sends `task_exited`. Runs the egress bridge where the session has the socket ([Session socket](skills-egress.md#session-socket)). EOF on stdin is a clean shutdown |
| **Dispatcher** | The shell around one worker's [state machine](#host-side-worker-lifecycle-confirmed). The `CtxHandler` is given per `invoke()`, so the run id, manifest and audit belong to that task |

### Protocol

JSON-RPC over stdin and stdout, one JSON object per line. It was chosen over HTTP or a Unix socket because it needs no port and no discovery.

| Frame | Direction | |
|-|-|-|
| `supervisor_ready` | worker → host | Once at startup, with `protocolVersion`. Container tier only |
| `task_invoke` | host → worker | Starts a task. `run` holds the run's id and the invocation's logical key, which `ctx.run()` returns ([Contracts](skills.md#contracts-confirmed)) |
| `ctx_call` / `ctx_result` | worker → host / back | A `ctx.*` call, correlated by `id` |
| `task_result` | worker → host | The outcome; a failure names its `errorKind` ([Run failures](skills-runs.md#run-failures-confirmed)) |
| `task_exited` | worker → host | Every process of the task is reaped and what it could write is empty. A container worker is reusable after it and not before. The wasm transport makes it up after the result, and the host then ends that child |

- Every `ctx_call` and `ctx_result` carries the `taskId`, set by the relay or the wasm bridge, **never by skill code**. The dispatcher serves a call only when it names the task in flight and that task has not returned its result; anything else is refused and logged.
- If the channel fails between `task_result` and `task_exited`, the host reports the delivered result, since its side effects happened, and discards the worker.
- A supervisor announcing another version, or none within 30 s, fails the worker's creation. A protocol change bumps `SUPERVISOR_PROTOCOL_VERSION` (`src/skills/protocol.ts`) and the runtime's `PROTOCOL_VERSION` together, **and so does the host coming to run something new in the image**: register's sessions have no supervisor, so an older image shows there as a pausing refusal (`schema_import_unavailable`, or `registrar_unavailable` behind the proxy), never as a version mismatch.
- `COGMO_SKILLS_IMAGE` defaults to the release's own tag in the release image and to `:latest` elsewhere, where a cached one may need a `docker pull`.

### Host-side worker lifecycle `[confirmed]`

Each worker channel, in both tiers, is a pure state machine (`src/skills/worker-state.ts`). `command(state, cmd)` takes a host command (acquire, release, invoke) and returns a `Result`, refusing what the state does not allow. `observe(state, fact)` takes a frame, a deadline or the channel ending, and never refuses. The `Dispatcher` carries out the effects they return.

| State | Meaning |
|-|-|
| `starting` | Awaiting the handshake |
| `idle` | Ready and free. Only `idle` can be acquired |
| `leased` | Held for one task: through a venv populate before its `task_invoke`, and after its exit until released |
| `running` | The task is on the worker. The only state that serves ctx calls |
| `awaiting_exit` | The result is in; the task's processes may be alive. Only its own `task_exited` leaves it |
| `dead` | Final: a refused or late handshake, the stream ending, a failed send, a passed deadline, a `task_result` or `task_exited` naming another task, or the host closing the channel. A `ctx_call` naming another task is only logged and ignored. Held until its caller releases it |

- A frame that is JSON but not of the protocol is refused during the handshake, and logged and ignored after it. A line from a container that isn't JSON is dropped silently.
- `invoke()` resolves to the task's outcome and its exit (`confirmed` or `unconfirmed`). A result delivered before the worker died is kept. A worker is reused only after a confirmed exit.
- The `died` effect says who ended the worker, `host` or `worker`; the pool counts only the second as an early death.

### Pool lifecycle `[confirmed]`

The pool's bookkeeping is a second pure state machine (`src/skills/worker-container/pool-state.ts`); `ContainerWorkerPool` is its shell.

- Every transition ends in `reconcile`: idle workers go to the oldest waiters, then it spawns for every waiter and for what is short of `min`, room permitting. **A waiter always has something to wait on**: a spawn, a busy worker, or a probe.
- The worker stays authoritative for leases. A worker that refuses a grant is marked `refused`, and the waiter goes back to the head of the queue.
- A dead worker counts toward `max` until it is disposable; a container tearing down does not, so during teardowns the sandbox can hold more than `max`.
- A worker is retired at `recycleAfterTasks` or `recycleAfterMs`, when its `invoke` threw, and when idle above `min` past `idleShutdownMs`.
- A failed spawn fails the oldest waiter. Until a spawn succeeds, a worker dies or the sweep runs, only waiters spawn, so a sandbox that fails every spawn is not retried in a loop.
- **Crash-loop cap.** A death is early when the worker died on its own, never leased, within a minute of its handshake. After three in a row, dead workers are not replaced at once: a waiter waits for a busy worker, or with none probes one spawn at a time, and the sweep spawns one toward `min`. A task that returns with its worker alive clears the count. So an acquire after the fault clears is served without a restart.
- `dispose()` rejects every waiter and tears down every worker, held ones included, and returns once no spawn or teardown is left. A rejected waiter's run finishes as an error, so no row stays in flight.

### State reset between tasks `[confirmed]`

Anything leaking from one task into the next is a security bug: module globals, monkey-patches, open files, threads, processes. So is a task still running when the next starts: it could call `ctx` under the next task's identity, read its input, or forge its result. So each task runs in fresh processes forked from the supervisor's imported modules (a few ms), and its whole process tree is killed before the worker is released.

```
supervisor   container root; subreaper, non-dumpable; holds the host channel, never reads it
  └─ relay   container root; reads the host channel for one task
       └─ task process   uid 1000; runs the skill; stdin/stdout are private pipes to the relay
```

- The relay forks the task process **before it reads anything from the host**, so no process that runs skill code ever holds the host channel or inherits another task's data. The supervisor never reads host input, so the heap every later fork starts from holds none.
- The relay stamps the task id on `ctx_call`s, delivers only `ctx_result`s that carry it, forwards one `task_result` with the id overwritten, and enforces the wall clock. Its expiry kills the task's processes only, so the worker stays reusable; the host's own, later deadline is what discards the worker.
- When the relay exits, the supervisor kills and reaps everything in its subtree but the egress bridge, repeating until none is left. `PR_SET_CHILD_SUBREAPER` makes a double-forked or daemonised process findable. Then it empties what the task could write, and only then sends `task_exited`. If the subtree won't empty within 2 s it exits, and the host discards the worker.
- The supervisor, relay and bridge are non-dumpable and run under another uid than the task, so it can't signal or trace them, or open their files through `/proc`. Task processes start a new session with `PR_SET_NO_NEW_PRIVS`.
- The supervisor runs a GC pass before each fork: the task process reuses the numbers of the fds it closes, so inherited garbage that owns one would close the task's.
- Task stderr is a log pipe the host never parses for frames. Each task opens it anew, since an inherited fd's flags and `flock` are shared.
- The supervisor starts isolated (`python3 -I -u -m cogmo_skills_runtime`): it runs in `$HOME`, which a task can write, and `-m` alone would put a planted `csv.py` there ahead of the standard library's.

`isolation: recycle` in `SKILL.md` retires the worker after the task. The default, `subinterpreter`, is process-per-task on a reusable worker; the name is reserved for a runtime that uses PEP 734.

| Rejected | Why |
|-|-|
| Subinterpreters (PEP 734) | NumPy and pandas don't support them ([numpy#24755](https://github.com/numpy/numpy/issues/24755)), asyncio across them needs a hand-rolled bridge, and at about 50 ms a task they are slower. Revisit when both change |
| A container per task | 1–2 s per invocation, the latency the pool exists to remove |
| `multiprocessing`, `pebble` | Neither kills a task's descendants or keeps the host channel from the task |
| Logical reset (`importlib.reload`) | Misses library state and monkey-patches |

<a id="inter-task-wipe"></a>

#### Inter-task wipe `[confirmed]`, except where marked

Any skill may carry injected code, so isolation between tasks rests on the sandbox, not on review. A warm worker hands the next task nothing writable the previous one could reach.

- **Read-only root.** Every session that runs skill code (workers, one-shots, register's import, check and test sessions) is created with `SessionSpec.readOnlyRoot`. A task can write only `/tmp` (a quarter of the session's memory), `$HOME` and `/var/tmp` (an eighth each), `/dev/shm` (an eighth) and `/dev/mqueue`, all tmpfs that counts against the container's memory (`taskIsolation`, `worker-container/task-isolation.ts`). The mounts belong to container root with mode 1777, since a task that owned one could leave a mode or an attribute on the directory itself. No session falls back to a writable root, and the supervisor refuses to start unless the root and each path are as expected, so it never wipes a directory that isn't its own. Compile and populate sessions run no skill code and keep a writable root.
- **The wipe.** Between the kill and `task_exited`, the supervisor empties those paths, dotfiles included, and removes every SysV IPC object; the session has a private IPC namespace, so no owner filter is needed. The removal runs in a process dropped to the task uid, which owns all a task can create, so the supervisor needs neither `DAC_OVERRIDE` nor `SYS_ADMIN`. No link is followed. The supervisor then looks again. A wipe that fails, takes over 2 s or leaves an entry exits the supervisor, and the host discards the worker.
- **Two uids.** The supervisor, relay, bridge and Cogmo's execs run as container root, which the rootless daemon maps to an unprivileged host user ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)), with only `SETUID`, `SETGID` and `KILL`. The task process drops to uid 1000 and confirms that no capability or supplementary group is left before the relay reads its task. A session with no supervisor drops the same way through `asTaskUser` (`setpriv` behind the exec's wrapper, not the exec's `User`, under which the wrapper couldn't record its process group).
- **What the wipe leaves.** Exec wrappers record their process groups in `/run/cogmo-exec`, a root-only tmpfs outside the wiped paths, so a task can neither read nor write it and teardown can still stop the group. The egress socket and CA bundle are read-only mounts.
- **Venvs.** `/skill-venvs` is read-only in every session that runs skill code ([Populate](#populate)).

`[proposed]` (S11) `containerTaskIsolated` claims all of this at boot, for the tier rules. While it is unset, a container-tier skill can reach `auto` only by declaring `isolation: recycle` and no dependencies, on a worker created for its task with no venv volume ([Risk tiers without a human](skills-authoring.md#risk-tiers-without-a-human)).

**Residuals.** The kernel is shared: a task that escapes the namespaces holds the container root's privileges and the host's view of the daemon's user, which owns the app container and its secrets; the answer to that is a microVM ([Container tier](skills.md#execution-two-tiers-confirmed)). Two tasks that cooperate can pass a few bits, through a wiped directory's modification time, the next free pid and the bridge's closed connections.

| Failure mode | What happens |
|-|-|
| The wipe fails or leaves an entry, the stderr pipe can't be reset, or the supervisor dies during it | the channel closes before `task_exited`; the worker is discarded, and no later task runs on it |
| A task leaves a tree too deep or too big to remove in 2 s | as a failed wipe; the task keeps its result |
| A task fills a tmpfs | its own writes fail with `ENOSPC` |
| An image without the wipe, or a session laid out otherwise than expected | the handshake refuses it; nothing is wiped |
| A process can't drop to the task uid | the supervisor tries a drop before `supervisor_ready`, so a waiting run ends `runtime_unavailable`. Later, the relay reads no task and the supervisor exits; a run sent in that instant ends `result_lost`, though no skill code ran |

### Sizing `[confirmed]`

`DEFAULT_POOL_OPTIONS` in `src/skills/worker-container/pool.ts`, and the settings boot passes over them:

| Parameter | Default | Setting | Notes |
|-|-|-|-|
| `min` | 0 | `COGMO_SKILLS_POOL_MIN` | Boot passes it over the code's own default of 1. With 0, the first invocation after an idle period pays the cold start; 1 keeps a worker always running |
| `max` | 3 | — | A worker is spawned on demand up to it rather than queueing |
| `recycleAfterTasks` | 500 | — | Bounds container drift |
| `recycleAfterMs` | 24 h | — | |
| `idleShutdownMs` | 30 min | `COGMO_SKILLS_POOL_IDLE_SHUTDOWN_MS` | Idle workers above `min` |
| `idleSweepIntervalMs` | 1 min | — | |

The pool is built at the first container-tier invocation, so an unreachable sandbox doesn't fail boot for a deployment that never uses one. Concurrent first callers share one construction; a failed one is retried by the next. `SkillRunnerImpl.shutdown()` disposes it before the sandbox shuts down ([infrastructure.md → Shutdown](infrastructure.md#shutdown-confirmed)).

A skill that declares `resources.cpu_shares` or `memory_mb` bypasses the pool: it gets a fresh container with its own budget, and pays the cold start each time.

## Dependencies `[confirmed]`

A skill declares direct Python dependencies in `SKILL.md`. Register checks the hash-pinned lockfile committed beside `skill.py`. Register installs the virtualenv on a persisted volume before its CPython checks, for either tier; a container task activates it, and installs it only when it is missing or not ready. One venv per lockfile hash, shared by workers and by skills with identical lockfiles. A skill without dependencies skips all of this and gets the stdlib and the runtime's pydantic.

### Declaration

`dependencies:` is a flat list of strict `name==version` pins, with a PEP 440 version (`packaging`'s `VERSION_PATTERN`). Every other form fails at manifest parse:

| Refused | Why |
|-|-|
| Ranges, bare names | Resolution drifts between registers |
| Extras (`pkg[foo]`) | Hide transitive surface from the classifier; declare the underlying package |
| URL and git refs | Bypass PyPI and hash pinning |
| Paths | Not portable, nothing to audit |

`skill_deploys.classifier_log` also reads a looser pin, since old rows hold some.

### Lockfile

`requirements.lock` sits beside `skill.py`, in the same commit as `SKILL.md`. A coding task's `.cogmo/prepare` writes it. The manifest's `dependencies` is what the classifier reads and authors edit; the lockfile is what `uv pip sync` installs. Register proves they agree: it runs `uv pip compile --generate-hashes --no-header --only-binary :all: -` in a short-lived sandbox session, with the `uv` of the `cogmo-skills` image, and compares the bytes. It takes no `--constraint`: uv writes that file's path into the lockfile, so the author's bytes would not match. Compiling by hand needs `--no-header`, since the header quotes the command line; the skills repo's `pyproject.toml` sets it.

#### Moving between architectures

A skill registered on amd64 runs on arm64 from the same lockfile, and the reverse, since `--generate-hashes` lists every platform's wheels. The first run installs a new venv. The lockfile itself differs only where a requirement carries a `platform_machine` marker (measured: byte-identical for 37 common packages with native code).

| On the new architecture | What happens |
|-|-|
| A pinned version has no wheel | the run ends `dependency_unavailable` |
| A requirement applies only there | **Residual:** the lockfile lacks it, so the import fails at run time. Recompile and register again |
| The skill is registered again with such a marker | refused as `requirements_lock_stale` |

### Cache layout

A named Docker volume (`COGMO_SKILLS_DEPS_VOLUME`) mounts at `/skill-venvs`:

```text
/skill-venvs/
  .uv-cache/                       # uv's wheel cache; the dot keeps it out of the reaper's set
  <hash>-py3.14/                   # a published venv: <lockfile hash>-<ABI tag>
    .ready                         # readers gate on this
  <hash>-py3.14.tmp.<sid>/         # mid-populate
```

- The cache and the venvs share one filesystem, so uv hardlinks. Across filesystems it silently copies, at about 100 times the disk ([uv #15149](https://github.com/astral-sh/uv/issues/15149)).
- The ABI tag is `py<major>.<minor>`, with the machine appended off x86_64 (`py3.14-aarch64`), since a lockfile's hash is the same everywhere and its wheels are not. Populator, reaper and task all ask the runtime's `python_abi_tag()`, so an image bump to another Python minor routes to a fresh venv and the host never needs to know the tag.
- **Two Cogmos on one Docker host must set different `COGMO_SKILLS_DEPS_VOLUME`s.** On a shared volume each one's reaper removes the other's venvs, and either's compromise reaches both.

The wasm tier keeps host-side directories under `COGMO_SKILLS_PATH`: `.pyodide-cache/`, `.pyodide-wheels/<lockfile hash>-pyodide<version>/` and `.wasm-children/` ([Wasm-tier boundary](#wasm-tier-boundary-confirmed)).

### Populate

The script (`POPULATE_SCRIPT`, `src/skills/deps.ts`): return if `.ready` exists; `uv venv` into the `.tmp.<sid>` directory; `uv pip sync --require-hashes --only-binary=:all:` from the lockfile on stdin; compile the bytecode, best effort, since a file that doesn't compile fails when it is imported; touch `.ready`; `mv -T` into place. The marker and the atomic rename are the synchronisation, since uv promises no atomicity for a directory ([uv #15335](https://github.com/astral-sh/uv/issues/15335)): of two populators one rename wins, and the loser sees `.ready` and succeeds.

- **A session of its own.** A populate (`populateInOwnSession`) never runs on a worker and runs no skill code. Its caller goes on once the session is deleted, or after 30 s of trying. It runs as the image's user, which owns the volume (1 CPU, 512 MiB, 256 pids, 180 s for the script). Behind the egress proxy it carries its subject's credential: the run's `populate`, or register's `verify_install`.
- **Who may write** the volume is `SessionSpec.dependencyCache`: `readOnly: false` only for a populate session and the reaper's, `true` for every session that runs skill code. A session without the field mounts no volume. So a task activates a venv no task can change.
- **A run** looks for `.ready` on its leased worker, as the task uid. On a miss, or a look that fails, a populate runs before the task is sent. **Register** runs one as its install session, for either tier.
- **No code of a dependency runs before a task imports it.** Bytecode is compiled at install, since tasks mount the volume read-only and would otherwise compile their dependencies at every run. The runtime's interpreter compiles it: the venv's own would run the `.pth` lines and `sitecustomize` a package brings, in the one session that can write other skills' venvs.
- The compile, populate and reap scripts run from `/` with `UV_NO_CONFIG=1` (`DEPENDENCY_EXEC_OPTIONS`), since a `uv.toml`, `pyproject.toml` or `.python-version` in the working directory could otherwise choose the interpreter or the index.
- **The volume's label.** The daemon creates a missing volume with `cogmo.skills_venvs=read-only`: every session that ran skill code on it mounted it read-only. A volume without the label is used, and `cogmo serve` warns at boot, since it may hold what a skill wrote. It has no `cogmo.managed` label, so the sandbox reaper leaves it alone.
- `--only-binary=:all:` forbids source distributions, which run arbitrary code at install. A package available only as one fails at register.

| Failure mode | What happens |
|-|-|
| The install fails, or its session doesn't start | the run ends `dependency_unavailable`, or `egress_unavailable` when the proxy is down; the worker goes back to the pool |
| The proxy is down on a hit | a task with no `network:` block runs |
| The worker dies during the install | the install is stopped; the task ends `runtime_unavailable` |
| Cogmo dies during it | the session lives until its `expiresAt` or the next boot's reconcile. Nothing reads a directory without `.ready`, and a later populate sweeps `.tmp.*` older than 10 minutes |
| Deleting the session fails | a task whose install finished goes on. A script given up may still publish a complete venv; no skill code ran beside it |
| An older Cogmo runs on the labelled volume | **Residual:** the label claims more than it can. The operator removes the volume before upgrading again ([deploy.md](../deploy.md)) |

### Activation

The task process prepends the venv's `site-packages` to `sys.path`, so a name collision resolves to the skill's pinned version. The runtime's own venv stays on the path. Skill code can reach `cogmo_skills_runtime`; the boundary is the container, not module visibility.

### Wasm-tier packages

`src/skills/pyodide-compat.ts` checks every pin of the lockfile, transitive ones included: bundled by the installed Pyodide at that exact version, or with a pure-Python wheel on PyPI. A mismatch is `wasm_incompatible_dependency`; such a skill declares `tier: container`. The check and its load test pass with a warning when they can't run (PyPI, Pyodide's lockfile or the cache unavailable); the schema import or the first run then surfaces a package that can't load. How the child gets them: [layer 4](#wasm-tier-boundary-confirmed). Its boot, installs included, is capped at 60 s (`worker_init_timeout`).

### Cache reachability

The `skill-venvs-reaper` cron removes a `<hash>-<tag>/` directory when no `skills` row, enabled or disabled, has that `lockfile_hash` with the reaper image's own tag, once the directory was published over 7 days ago. The 7 days protect a venv a register has just installed, not one a deploy has just replaced. Reachability rather than LRU, since a rarely used skill would lose its venv and pay for it at the next run. A directory that becomes reachable again within a tick can be reaped once; the next invocation republishes it.

`.uv-cache/` is never pruned (`todo.md`): it grows by one entry per name, version and platform. It outlives a uv upgrade on purpose. **Residual:** a wheel an older uv unpacked and a newer one refuses keeps installing until the cache is lost; its lockfile's next install is then refused, naming the wheel.

### Classifier inputs

The classifier reads the direct dependencies, not the lockfile: they are what the author saw. The lists are in `src/skills/ast-rules.ts`.

| Category | Tier |
|-|-|
| **Allowlist** (`httpx`, `requests`, `pydantic`, …) | does not block `auto` |
| **Neither list** | at least `notify` |
| **Approve list** (`boto3`, `paramiko`, `stripe`, …), a fixed list matched by exact name | `approve` |

### Security posture

- **Isolation between skills rests on the sandbox, not on review** ([Inter-task wipe](#inter-task-wipe)). Hash pinning covers what is installed; the read-only mount covers what the volume holds afterwards.
- The runtime venv is root-owned and read-only to the task uid, so a task can't swap the interpreter the populate and reap scripts run.
- Every wheel is hash-checked in both tiers: by `uv pip sync --require-hashes`, and by the host for the wasm tier, since micropip has no equivalent.
- The index is public PyPI, untrusted but verified. `[research]` A pull-through mirror would add a quarantine window for new versions, and a place to verify PEP 740 attestations.
