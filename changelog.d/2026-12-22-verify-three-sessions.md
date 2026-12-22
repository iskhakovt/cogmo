A coding task's verify runs in three sessions, so no session that runs the task's code holds a credential and the one that pushes runs none of it.

- **Stage** commits the worktree unsigned and checks that commit out into a scratch directory beside the worktree, with the git-ignored files (`node_modules`, `.venv`) copied in. It has no credential and no Docker socket.
- **Suite** runs the repo's verify command in that checkout, with no Claude token, no askpass directory, no task home and no path to the worktree. A suite that relied on something the author's session left in its home has to fetch it.
- **Publish** mounts the worktree read-only and signs the staged tree from a repository of its own, as one commit on the last one the task published, or on its base. The author's own commits arrive on the PR as one commit per verify, and a branch whose history a fix pass rewrote still pushes.

`coding_tasks.published_commit` records what was pushed, which is how teardown knows a published worktree from one with work to salvage. A failed staging ends the task as `stage_failed`. A verify run open across the upgrade that had not pushed fails as `sandbox_not_released`, rather than running its suite beside the push credentials.
