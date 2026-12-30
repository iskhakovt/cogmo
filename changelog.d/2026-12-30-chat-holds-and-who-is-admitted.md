**A message held behind the "pick up where we left off?" prompt is answered once.** When Telegram refuses the prompt's buttons after the hold is saved, the hold keeps the message and is resolved as a fresh chat at once. If that fails too, its waiter resolves it at the timeout.

**The prompt counts the user's own messages.** `BOUNDARY_PROMPT_MIN_USER_TURNS` leaves out tool results and harness prompts, which are stored as `user` rows, so a single question that used two tools stays a one-shot.

**A `mapped` or `create` channel admits only the handles it lists.** Identity resolution honours a wildcard row on a `fixed` channel only.

**A non-private conversation's history isn't served outside its thread.** `conversations.getMessages` answers `access_denied`, as resuming and naming one do.
