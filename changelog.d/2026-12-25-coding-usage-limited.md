**A coding task that the Claude subscription's usage limit ends says so.** It fails `usage_limited`, not `cli_exit_error`, and the message names when the limit resets. `coding_tasks.usage_resets_at` holds the reset when the CLI gives one that lies ahead and within eight days. The reason comes from the CLI's own error code (`usage_limit_reached`), never its text, so any other 429 is still `cli_exit_error`. Nothing restarts the task: delegate it again after the reset.

A test runs the pinned Claude Code against a loopback server that refuses it with and without the limit's headers, so a version that renames a field fails it.

Two migrations add the reason, the column and its CHECK.
