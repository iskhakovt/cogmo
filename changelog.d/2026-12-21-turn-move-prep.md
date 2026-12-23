Preparation for moving the chat turn to Temporal; the turn still runs on Inngest.

- Every tool declares a retry class (`safe`, `in_settle`, `once`), which the turn on Temporal reads to decide how many attempts a call gets. The class joins the tool table a turn freezes, so each existing conversation opens one prompt epoch at its next turn, a one-time prompt cache miss. `memory_retain` is `in_settle`: its row is written in the tool call's settle transaction, so a retried or late attempt stages it once. `edit_file` and MCP tools run once.
- Web tools and MCP calls throw a cancelled call's abort instead of answering it as a rejection.
- Telegram deletes a streamed preview at finish when a take-back emptied it, so a degraded pipeline stage's discarded fragment no longer stays above its failure notice. A buffer emptied by a sent photo's or file's banner is kept, and a failed delete is logged and leaves the message.
- `cogmo turn wake <conversation-id>` wakes a conversation whose pending messages nothing answers. With no pending message it records nothing and says so.
- Final delivery reads each session's text coverage and sent media as positions in the reply's media, the shape the turn workflow's `finishStream` reports.
- The Temporal worker's attempt log lines carry a turn activity's ids, iteration, position, generation and lease.
