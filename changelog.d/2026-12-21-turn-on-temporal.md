The chat turn runs on Temporal. The Inngest `handle-message`, its worker-death reconcile, `recover-conversation` and the `conversation/errored` event are removed; a pipeline stage still runs on Inngest.

- `route-wake` routes every `inbound/ready`: a window wake that finds a turn held defers its rows to that turn; any other wake records an owed `turn/wake`, which starts `handle-message` on the conversation's turn lane.
- `handle-message` is `turnWorkflow`: admission, the model iterations, tool calls grouped by retry class (up to 50 at once), the reply's persistence and delivery, and continue-as-new at iteration boundaries. Its activities carry ids and kinds only, heartbeat every 5 s where they run long, and write under a lease taken from the attempt.
- A failed turn records its failure kind, its settlement wake, its cooldown and the cooldown's lapse wake in one transaction, retried without limit, so a crash after the commit still wakes deferred messages. The failure kind decides the cooldown and whether the user gets a notice: an abandoned turn and a turn whose rows were deleted get none.
- A turn workflow that fails outside its own exit (a bug, a terminate, a cancel) is reported on its lane by `report-turn-failure`, which fails the held turn and sends the notice.
- `turn-reconcile` runs every 5 minutes: it fails as `abandoned` a held turn whose workflow closed more than 15 minutes ago or is unknown to the server, records once more a settlement wake nothing consumed, and delivers the owed replies of a closed turn workflow.
- The in-cooldown notice is sent only for the cooldown admission found. A first model request refused with 400 or 413 marks the turn's attachments rejected.
- A tool call whose double-encoded arguments carry an escaped NUL runs on the value with each NUL replaced instead of failing on every attempt; a NUL in an argument key rejects the call.
- `conversation/degraded.reason` carries the stored degrade reason only.
- While the turn is on Temporal and the stage runner on Inngest, a chat turn and a pipeline stage on one conversation can overlap; the stage's move restores the shared lane.
- A chat turn opens no execution span until the Temporal worker gains tracing.
