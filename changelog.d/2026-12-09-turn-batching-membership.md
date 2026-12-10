A turn's batch is explicit membership, not a cursor. Each inbound row carries a batching status (`pending`, `claimed`, `answered`, `exempt`, `legacy`) and the turn that claimed it, and a `turns` row records each execution: its inbounds, its source class, its outcome and failure kind, and the reply it wrote. Admission is one transaction that opens with a write to the conversation row, reads the cooldown against the database's clock, and either admits the pending rows of one source class, defers to the open turn, or admits nothing. A settlement wake takes only its settled turn's deferred rows that are still `pending`.

What changes in behaviour:

- A message that commits late with a lower id than one already answered is answered by the next turn; under the cursor it was never read.
- A scheduled fire that lands inside a user message's debounce window no longer fails the turn: a batch holds one source class, and the other class is admitted by the wake that follows the turn's completion.
- A wake that arrives while a turn is open defers to it, and the turn's completion owes one `inbound/ready` (`turn-settled-<turnId>`) that admits what waited. `TURN_BUSY_POLICY` names the policy: `queue` is the default and the only value accepted; `interrupt` is reserved and refused at boot.
- `DEBOUNCE_RESUME_POLICY` is removed. A deployment that still sets it is refused at boot with the replacement for its value; `await_input` has none.
- The turn's user row is written once per turn, so a retried step cannot insert a second one.
- A failed turn releases its rows to `pending` inside the cooldown write, and the next wake after the cooldown retries them.
- A run that fails after its reply committed (delivery, `response/ready`) arms no cooldown and sends no failure notice: its turn is already `completed`.
- A turn whose inbound rows are deleted with their channel settles on the rows that are left, so the conversation keeps answering.

Migrations `0104`–`0106` add the table and columns, backfill every existing inbound row (pipeline rows `exempt`, rows at or below the greatest cursor among the conversation's chat replies `legacy`, the rest `pending`), then add the constraints.
