Coding tasks can be started by a skill draft, the first part of what drafts need from coding delegation (design/coding-delegation.md → Draft tasks). Nothing starts one yet.

**Names.** A new task of every source takes its branch and its worktree directory from its full id: `cogmo/<task-id>` and `<worktrees>/<repo>/<task-id>`. The id's first 48 bits are its millisecond, so a name cut to them could be shared by two tasks, and the second would adopt the first's clone. A task that already has names keeps them.

**The `skill_draft` source.** Such a task has no conversation, clears its own plan gate and is re-armed like an automated one, and the auto-register skips it (`draft_task`), since the draft registers its own attempt. Its branch is `draft/<task-id>`, which the auto-register of 3.0.0 also refuses. `chk_coding_tasks_draft_shape` holds the row to its draft's id, its idempotency key and that branch, so 3.0.0 fails such a task rather than naming it `cogmo/…`.

`admitCodingTask` takes a `source`, a user's conversation or a draft, and the pre-submit reads a `base_moved` verdict, which opens the PR and leaves the ending to the draft.

A remote whose rules limit the branches Cogmo's identity can push must allow `cogmo/*`, and for the skills repo `draft/*`.
