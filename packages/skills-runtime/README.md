# cogmo-skills-runtime

Python runtime that ships inside `ghcr.io/iskhakovt/cogmo-skills:<version>`.
Owns the supervisor + runner for container-tier skills — see `design/skills.md`.

## Layout

- `src/cogmo_skills_runtime/supervisor.py` — long-lived parent. Per
  task it forks a relay, which forks the task process behind private
  stdin/stdout pipes, relays that task's frames to and from the host
  and enforces the wall clock. Once the relay exits, the supervisor
  kills and reaps every process the task left, empties what it could
  write and sends `task_exited`. EOF on stdin = clean shutdown. It runs
  as container root and drops each task process to `cogmo`, uid 1000,
  and serves only in the session the host creates for it: a read-only
  root with a tmpfs at each writable path.
- `src/cogmo_skills_runtime/runner.py` — per-task runner. Compiles the
  skill body, runs `async def run(inputs, ctx)`, services `ctx.*`
  RPCs over its stdin/stdout, emits one `task_result`.
- `src/cogmo_skills_runtime/bridge.py` — the egress bridge: a loopback
  port piped to the session's egress socket, `/run/cogmo/egress.sock`.
  The supervisor forks it where that socket is mounted; a session with
  no supervisor runs it with `python3 -I -m cogmo_skills_runtime.bridge`.
- `src/cogmo_skills_runtime/__main__.py` — entry point. The TS worker
  spawns this via `python3 -I -u -m cogmo_skills_runtime`.
- `src/cogmo_skills_runtime/abi.py` — the `py<major>.<minor>` tag that
  names skill venvs, with the machine appended off x86_64. The supervisor calls it; the host's populate and
  reap scripts run it with the runtime interpreter,
  `/opt/cogmo-skills/.venv/bin/python3 -I -m cogmo_skills_runtime.abi`.
- `src/cogmo_skills_runtime/{check,schema,skill_tests}.py` — what register
  runs on a skill: its import, its input and output schemas, its tests.
- `src/cogmo_ctx/` — the `ctx` a skill receives, with `CtxError`,
  `SkillError` and the `Bridge` protocol. Pure Python: the runner's relay
  pipe is its container-tier bridge, and Cogmo's wasm child embeds the
  same files.
- `toolchain/` — the project files and `CLAUDE.md` Cogmo commits to the skills
  repo.
- `contract/` — generated from the host's code: the worker protocol's JSON
  Schemas and the runtime's package list.
- `tests/` — pytest suite; `test_task_isolation.py` runs the supervisor
  as a subprocess and speaks the host protocol to it.

## Dev workflow

```sh
cd packages/skills-runtime
uv sync
uv run ruff check
uv run ruff format --check
uv run pyrefly check
uv run pytest
```

Mutation testing runs only in Docker, from the repo root: `pnpm test:mutation:skills` (`design/testing.md` → Mutation Testing).

## Production

Built into `ghcr.io/iskhakovt/cogmo-skills:<version>` by
`docker-bake.hcl`'s `skills` target. The image ships the package's
`.venv` at `/opt/cogmo-skills/.venv` and adds it to `PATH`; `python3
-m cogmo_skills_runtime` resolves to the runtime entry point.

The supervisor announces `PROTOCOL_VERSION` on startup and the host
refuses any other (`SUPERVISOR_PROTOCOL_VERSION` in
`apps/server/src/skills/protocol.ts`), so an image speaking another
protocol version fails at worker creation. Bump both together on a
protocol change, and when the host comes to run something new in the
image.
