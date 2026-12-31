A coding task's container outlives the work in it. Its expiry was `CODING_TASK_IDLE_TTL_MINUTES` (20 by default) after its creation, so the reaper could remove it under a session or a test suite that was still running and allowed to. The expiry is now that long after the latest the container's work can end: the CLI session, the staging, the repo's own suite limit or the push.

An approved plan runs in the plan's container only while that container outlives another session; otherwise it gets a new one. A container left idle is therefore kept longer than before.
