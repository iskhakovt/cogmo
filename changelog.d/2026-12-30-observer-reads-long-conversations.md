**The Observer reads a long conversation to the end.** One pass reads at most ten turns, and the rest waited for a next pass that a finished conversation never gets. A pass that leaves turns now starts the next one itself, one at a time per conversation, until everything is read. After a provider outage it tries again half an hour later. It stops at 20 follow-ups in a row, or at 400 model calls per user in a day and then goes on once the day's count allows. The turns left show in `/learned`, in the log and in the answer to `/reflect`.

**`cogmo observer backlog` lists the conversations with unread turns.** `--send` has a running `cogmo serve` read them, oldest first, as far as the daily budget goes; run it again the next day for the rest. Private profiles are left out.

**A turn read late counts from its own date.** Its facts reach memory dated by the turn, with "tomorrow" read against that day. An old correction no longer undoes a rule stated or withdrawn since, and learned rules of equal rank are listed by when they were last stated.

Migration 0144 adds `steering_rules.stated_at` and `evolution_events.run_id`.
