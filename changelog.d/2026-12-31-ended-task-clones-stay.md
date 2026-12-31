**A failed or cancelled coding task keeps its clone.** The run still pushes unpushed work to `refs/cogmo-wip/<task id>`, but no longer deletes the clone, so ignored files, stashes and other branches in it aren't lost. A version that was staged and then edited again is now kept too, as a commit of its own.

Clones add up under `COGMO_WORKTREES_DIR`, as those of tasks with a pull request already did. Nothing removes them yet; delete one by hand once you've looked at it.
