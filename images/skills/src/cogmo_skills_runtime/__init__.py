"""cogmo-skills-runtime — the python runtime inside cogmo-skills containers.

Three modules carry the runtime, and `abi` names the skill venvs:

- `supervisor`: long-lived parent; per task, forks a relay that runs the
  task process behind private pipes, then kills everything the task left
  and sends `task_exited`. EOF = clean shutdown.
- `runner`: per-task runner; compiles + runs the skill, emits one
  `task_result`. Task processes execute `runner._main(...)` directly.
- `bridge`: pipes a loopback port to the session's egress socket, where
  one is mounted.

The TS host (`src/skills/worker-container/worker.ts`) spawns this package
via `python3 -I -u -m cogmo_skills_runtime`. See `design/skills-runtime.md` ->
"Warm pool" for the protocol contract.

Importing the package imports none of its modules. The host's populate
script runs `-I -m cogmo_skills_runtime.abi` under the runtime interpreter
on every install of a lockfile; an eager `supervisor` import here would import `abi`
first, and runpy would warn on stderr that it was already loaded.
"""
