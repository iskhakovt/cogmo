`/health` now warns when memory stops working. `memory:recall` warns when a recall fails and three test recalls after it do too, and passes again once one works; it also checks at startup, so a restart during an outage doesn't hide it. While it warns, a message no longer waits up to 5 seconds for a recall that can't succeed. The agent is told when memories couldn't be looked up, so it doesn't answer as if it knew nothing about you. The `memory_recall` tool still tries.

`memory:operations` warns when a Hindsight operation has been in `processing` for an hour without moving, which silently stops memories from being consolidated, and names the command that shows it: `hindsight-admin worker-status`. See `deploy.md` → Memory checks.

`cogmo.memory.recall.failures` also counts the turns that skipped recall during an outage.
