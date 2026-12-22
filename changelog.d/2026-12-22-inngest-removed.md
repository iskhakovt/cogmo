**Breaking:** cogmo runs without Inngest and Redis. Temporal is the only orchestration engine; the Inngest client, its connection and HTTP endpoint, and its boot check are gone.

`serve` ignores every `INNGEST_*` variable still set and, once the move to Temporal is `done`, logs one warning that names them. Keep the Inngest settings until then, since going back needs them; afterwards remove them and retire the Inngest and Redis services.

On SIGTERM, `serve` goes straight to its bounded teardown.
