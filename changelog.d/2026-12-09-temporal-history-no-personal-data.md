Five paths that put personal data into workflow history are closed, and two error values that carried free text reach it as their kind. User-authored labels still reach it (pipeline and stage names, skill names in cron fires, custom compartment names and profile classes in the observer's tags, a PR's URL), tracked in todo.md.

- **Failures.** A thrown error reached history with its message, cause chain and stack, and a database error's message quotes the parameters of the query that failed, so a failed insert could record a message's text. The worker's activity interceptor now logs the error with its workflow and activity ids and rethrows one carrying only the failure's type, retry flags and details. The observer's own wrapper for this is removed.
- **`coding/task/failed`** no longer carries `detail`; the announcer reads it from the task's row.
- **`conversation/boundary/pending` and `conversation/boundary/resolved`** no longer carry the chat's platform address; `resolved` names the channel session, and the prompt edit reads the address from that row.
- **Skill auto-register** returns ids, a status and an enum skip reason in place of the whole registration result.
- **Model catalog refresh and flow contract errors** reach history as their kind: a refresh's source URL, fetch error or parse diagnostic, and an event's schema issues, are logged on the worker.
- **The orphan run-branch sweep** passes a repo id and resolves the remote inside the activity; its outcomes carry kinds and an HTTP status, with the provider's error text in the worker's log.

A failure's text is now read from the worker's log, not from the Temporal UI.
