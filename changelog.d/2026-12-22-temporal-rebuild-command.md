**`cogmo temporal rebuild` recovers from a lost Temporal or a restored Cogmo database.** It records that a new, empty namespace replaces the last one, and the next `serve` re-arms unfinished work from Cogmo's database. It refuses while a `serve` runs on the same database, on a namespace that isn't empty, and on one an earlier rebuild left.

`serve`, and the commands that publish to Temporal, now refuse a namespace this database's work wasn't handed to, so a mistyped address can't start the work a second time. After the re-arm, replies whose workflow was lost with Temporal are sent.

`deploy.md` has the procedures: Losing Temporal's databases, and Restoring Cogmo's database. Temporal's own databases need no backup.
