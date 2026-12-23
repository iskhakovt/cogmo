**The skills repo's author has no shell, and its tests no network.** A coding task on the skills repo runs the Claude CLI in its restricted mode, with file tools only and nothing loaded from the worktree. After it, Cogmo runs the base commit's `.cogmo/prepare` in a session with no credential: it writes each changed skill's `requirements.lock` from wheels alone, formats its Python and fetches what its tests need. The suite then runs with no credential, no network and no Docker socket. When either step fails, a fresh session gets the output and fixes it, twice at most per task.

Register's lockfile compile takes wheels only too, so a skill whose dependency has none is refused there instead of failing at its first run.

`/repo add` refuses the name `skills`, whose row Cogmo writes itself.

A skills task in flight across the upgrade fails `install_failed` if it was cut before this release's toolchain. The conversation gets a notice; delegate it again.
