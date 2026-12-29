`/health` now warns when memory stops working. `memory:recall` warns when a recall fails and three test recalls after it do too, and passes again once one works; it also checks at startup, so a restart during an outage doesn't hide it. Until then, a message no longer waits for a recall that can't succeed. It also warns, `flapping`, when three messages' recalls in a row fail although a test recall works each time; messages still try then, and it clears once one of their recalls works. The agent is told when memories couldn't be looked up, so it doesn't answer as if it knew nothing about you. The `memory_recall` tool still tries.

`memory:operations` warns when a Hindsight operation has been in `processing` for an hour without moving. A stuck consolidation silently stops every later one. The warning names the command that shows it: `hindsight-admin worker-status`. See `deploy.md` → Memory checks.

`cogmo.memory.recall.failures` also counts the turns that skipped recall during an outage.
