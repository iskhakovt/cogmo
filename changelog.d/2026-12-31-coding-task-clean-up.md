**Ended coding tasks are cleaned up, and nothing unpublished is deleted.** Once a day Cogmo looks at the clones of coding tasks that ended, or whose pull request closed, at least 14 days ago. It deletes a clone only if every commit, tag, staged change and file in it is on the remote; ignored build output, such as `node_modules`, doesn't count. Any other clone stays, and one message tells the owner which were deleted, which stay and why, and where they are.

A failed or cancelled run no longer deletes its clone on the spot, so ignored files, stashes and other branches it leaves aren't lost. A version staged and then edited again is committed too, where only the last edit was before.

- Clones of tasks that ended before the upgrade get 14 days from it, and stay on disk until then.
- A clone with a `.env`, a Git LFS store or a submodule, or of a skill draft's later attempt, is always kept: delete it yourself once you've looked.
- Each task's home volume, `cogmo-task-home-<task id>`, stays, since it holds the only transcript of the session.
