Pipeline stages run on Temporal, in the same per-conversation lane as chat turns. A stage survives a restart mid-turn, pauses on a provider outage the way a chat turn does, and a lost event no longer strands its run. `cogmo pipeline resume` also restarts a run that stalled while running.

Runs in flight at the upgrade are picked up at boot. A failed or cancelled stage can send its notice twice.
