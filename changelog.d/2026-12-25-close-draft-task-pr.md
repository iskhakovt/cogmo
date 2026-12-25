Coding delegation can close a skill draft's pull request and keep the commit it published (design/coding-delegation.md → Draft tasks → Closing a PR, The attempt's commit). Nothing starts a draft yet.

**`closeTaskPr`** closes an ended task's PR and keeps its branch. It acts on the PR the task's row records, in the repository that PR's URL names, and only while the PR's head is the task's branch; with none recorded, it looks for an open PR at the task's published commit. A PR already closed or merged is a success, so a repeat is safe.

**`reconcileTaskPr`** calls it for a draft's task that ended `failed` or `cancelled`, so a PR created while its draft was being abandoned doesn't stay open. A PR not yet recorded, whose branch somebody else moved, is neither attached nor closed. When GitHub can't be reached, the activity is retried.

**`fetchTaskTip`** fetches a task's published commit into the local skills repo under `refs/cogmo-draft/<task-id>`, where `cogmo skills register --branch` can't name it.

For every coding task, a GitHub token refused while the opened PR is being read fails the task `pr_auth_failed`, not `pr_open_failed`; a GitHub rate limit answered with a 403 no longer counts as a refused token; and an open PR from the task's branch is found after its repository was renamed.
