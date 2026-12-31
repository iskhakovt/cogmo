# Infrastructure

## Runtime Requirements `[confirmed]`

| Dependency | Version | Purpose |
|-|-|-|
| PostgreSQL | 18+ recommended (15+ with an SQL polyfill) | Application state (Drizzle) + Hindsight server storage (pgvector). PG 18 ships native `uuidv7()`; older versions get a `plpgsql` fallback from `scripts/init-db.sql` that is non-monotonic and lower quality — fine for dev, avoid in production. |
| pgvector | latest | PostgreSQL extension for vector storage. Dev/test uses the `pgvector/pgvector:pg18` image. |
| Hindsight | the range in `cogmo.hindsightCompat` (`apps/server/package.json`); boot refuses others | Self-hosted memory server (`ghcr.io/vectorize-io/hindsight`), HTTP API on port 8888 |
| Temporal | Server 1.33.0 | Durable orchestration ([orchestration-temporal.md](orchestration-temporal.md)). `temporalio/server` on its own `temporal` and `temporal_visibility` databases in production, the CLI's dev server (`temporalio/temporal`) in dev and tests. The in-process worker's native bridge is a prebuilt glibc binary for x64 or arm64 Linux |
| Node.js | 26+ (LTS Lithium) | Runtime |
| Docker Engine | 25+ (API 1.44) | Local-Docker sandbox backend. The Docker API proxy reads every route with API 1.44 semantics and denies an older version prefix, and a request with no version prefix gets the daemon's own ([sandbox.md → Proxy Design](sandbox.md#proxy-design)) |

## Local Development `[confirmed]`

Testcontainers via `apps/server/scripts/dev-infra.ts` — starts PostgreSQL (with pgvector), RustFS, Temporal and Hindsight as reusable containers, applies migrations, seeds and runs the non-interactive setup, then spawns the backend and the web UI's dev server with injected env vars. It needs `ANTHROPIC_API_KEY`, from the environment or `.env`, and keeps a generated master key in `.dev/master-key`. No Docker Compose files needed. Temporal is the CLI's dev server with the `cogmo` namespace; it keeps its state in memory, so restarting its container drops every workflow, and the script then runs `cogmo temporal rebuild` ([temporal-rebuild.md](temporal-rebuild.md)).

```bash
pnpm dev         # start infra, the backend and the web UI
pnpm dev:infra   # start infra only (prints env vars)
```

Containers survive across restarts (`withReuse()`). `Ctrl+C` stops the backend and web UI; containers keep running. Use `docker stop` to kill them.

From source, the worker bundles the workflow code at boot (`productionWorkflowBundle` in `src/temporal/worker.ts`). The build writes the bundle to `dist/workflow-bundle.js` beside the server bundle, and the image's worker reads that, so the image ships neither webpack nor SWC (`scripts/prune-deploy.ts`).

## Configuration `[confirmed]`

All configuration via environment variables. See `src/env.ts` for the schema.

| Variable | Default | Purpose |
|-|-|-|
| `DATABASE_URL` | `postgresql://cogmo@localhost/cogmo` | PostgreSQL connection |
| `TEMPORAL_ADDRESS` | required | Temporal frontend, `host:port` |
| `HINDSIGHT_URL`, `HINDSIGHT_API_KEY` | required | Hindsight |
| `COGMO_MASTER_KEY` | required by `cogmo serve` | [Encryption scheme](#encryption-scheme) |
| `NODE_ENV` | required | `development`, `production` or `test` |
| `LOG_LEVEL` | `info` | Pino log level; `trace` adds each SQL statement, without its parameters' values |

[deploy.md](../deploy.md) lists the rest.

## Secrets `[confirmed]`

### Encrypted DB storage

All application-level credentials (LLM provider API keys, channel bot tokens, web tool keys) are stored as encrypted rows in a `secrets` table. The DB is the runtime source of truth. Web tool keys (`TAVILY_API_KEY`, `OPENROUTER_API_KEY`) fall back to env vars for dev convenience, and boot stores `FAL_API_KEY` as the `fal_api_key` secret when there is none; all other credentials are DB-only.

```sql
secrets (
  id            UUID v7 PK,
  name          TEXT NOT NULL UNIQUE,    -- 'llm_provider:anthropic', 'tavily_api_key'
  ciphertext    TEXT NOT NULL,           -- base64-encoded (Drizzle has no built-in bytea)
  nonce         TEXT NOT NULL,           -- base64-encoded, 12 bytes random per row
  description   TEXT,
  validated_at  TIMESTAMPTZ,             -- last successful provider ping
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
)
```

Auth tag is appended to ciphertext by `@noble/ciphers` (standard GCM convention). Channel credentials use **secret references**: `channels.credentials` stores `{ tokenSecretName: "telegram_bot_token" }`, and the registry resolves the reference to the actual value at adapter startup. Adapters never see secret names — they receive resolved credentials transparently.

**Secret names.** `src/secrets/names.ts` builds every name a provider's key is stored under, so no provider name an operator picks can reach another row:

| Row | Written by | Read |
|-|-|-|
| `llm_provider:<name>` | `cogmo provider add`, both setup modes | By `llm_providers.secret_id`; `web_answer` also reads `llm_provider:openrouter` by name |
| `image_provider:<name>` | `cogmo image-provider add`, the wizard | By `image_providers.secret_id` |
| `fal_api_key` | Setup, `FAL_API_KEY` at boot, `cogmo image-provider add fal fal` | By name in the fal seed, then by the `fal` provider's `secret_id` |
| `tavily_api_key` | Setup | By name at boot |
| `mcp:<server>:<key>` | `cogmo secrets set`, once the server's config names it | By name when the server connects |
| `skill:<key>` | `cogmo secrets set` | By name, by any skill whose `SKILL.md` declares it: `ctx.secrets.get`, or the egress proxy for a bound one |
| `openrouter_api_key`, other `<name>_api_key` | Nothing. Rows from before migration 0121 stay | By name only: `web_answer` after `llm_provider:openrouter`, and any skill or MCP server that names one |

### Replacing a secret `[confirmed]`

`cogmo secrets set <name>` (`src/secrets/replace-secret.ts`) updates the value of a stored row and clears `validated_at`. The row keeps its id, so a provider, voice config or channel that points at it needs no change.

- **The value** comes from standard input, never from an argument or an environment variable. It refuses a terminal: a prompt that hides pastes of any shape would be a terminal reader of its own. It is neither printed nor logged, nor checked with its provider. A blank one is refused, as are bytes that aren't UTF-8.
- **An unknown name is refused**, with the names stored: a mistyped one would leave a row nothing reads and the old key in use. The write updates the row the name was checked against. It creates one in two namespaces, which no other part of Cogmo uses: `mcp:`, for a name an MCP server's config refers to, and `skill:<key>`, where the key is up to 64 lower-case letters, digits, `-` and `_`, starting with a letter or digit. A skill's isn't checked against a manifest, as a key may be stored before its skill is written; one that doesn't match fails the run as not configured.
- **Two kinds are refused:** `github_identity:<name>`, a JSON bundle setup builds, and `egress-ca/<n>`, which only a rotation may replace, since a running proxy signs with it.
- **A running `serve` isn't told.** An LLM or image provider is kept once loaded, tool keys and channel tokens are read at boot, and an MCP server's when it connects. The Claude Code token, voice keys and `ctx.secrets.get` read the row at each use. After a replacement the command says to restart, which covers them all.

### Encryption scheme

AES-256-GCM via `@noble/ciphers`, HKDF-SHA256 key derivation via `@noble/hashes`.

**Master key:** 32 random bytes, base64-encoded, provided via `COGMO_MASTER_KEY` env var (or `COGMO_MASTER_KEY_FILE` for Docker secrets). Generated by `cogmo gen-key`. Required for `cogmo serve` — bootstrap throws if missing.

**Key derivation:** HKDF-SHA256 with a fixed salt and one info string per purpose, `cogmo/<purpose>/v1`, so a compromised derived key doesn't expose the others:

| Purpose | Key for |
|-|-|
| `secrets-at-rest` | every `secrets` row, the skills egress CA among them |
| `s3-objects` | attachments and workspace files under `S3_CLIENT_ENCRYPT` |
| `web-login-token` | the web UI's login token ([web-ui.md](web-ui.md#auth-and-bind)) |
| `skill-egress` | per-run egress credentials ([skills-egress.md → Egress proxy](skills-egress.md#egress-proxy)) |

The `v1` tag allows deriving a purpose's key anew without rotating the master key.

**Why `@noble/ciphers`:** Stateless API (`gcm(key, nonce).encrypt(plaintext)`) eliminates the call-order footguns in `node:crypto`'s stateful cipher API. Cure53-audited (September 2024, full scope). ~11 KB gzipped, pure TS.

### Master-key rotation `[proposed]`

Rotation is offline and isn't built (`todo.md`):

1. Stop `cogmo serve`, so no run holds an egress credential.
2. `cogmo rotate-master-key --new-key-file <path>` takes the bootstrap lock, then tries the writer lock exclusively (`pg_try_advisory_lock`, a fixed key beside the bootstrap lock's) and refuses while anyone holds it. Every process that writes `secrets` rows (every caller of `putSecret`: `cogmo serve` from its core stage, and for their run the CLI writers such as `cogmo setup`, `cogmo provider add` and `cogmo image-provider`) holds that lock in shared mode (`pg_advisory_lock_shared`) on a reserved connection for its whole life, as `bootstrapLock` reserves one; shared mode lets a CLI writer run beside `cogmo serve`; a second serve holds the writer lock too, but its egress listener waits for the proxy lock, so deploys stop the old serve first ([skills-egress.md → Proxy holder](skills-egress.md#proxy-holder)). A process whose reserved connection drops exits, since Postgres has released its lock. A dead process holds nothing. So no writer can encrypt under the old key after the commit, and a writer that starts afterwards fails its key check: every secrets writer, not only serve, takes the shared lock first and then decrypts one existing `secrets` row before its first write, stopping when the key does not fit; a writer that checked before taking the lock could pass under the old key and write after the commit. The command then decrypts every `secrets` row under the current key and re-encrypts it under the new one, each with a fresh nonce, in one transaction; a row that fails to decrypt aborts it with nothing written. It refuses while `S3_CLIENT_ENCRYPT` is on, and while any object in the bucket is encrypted, which it checks by a ranged read of each object's first bytes against the blob envelope's magic prefix (`src/secrets/blob-envelope.ts`), since re-encrypting objects cannot share that transaction and has no design yet.
3. Point `COGMO_MASTER_KEY` (or `_FILE`) at the new key and start `cogmo serve`. Boot takes its shared writer lock, then decrypts one `secrets` row before it serves anything, and refuses to start when the key does not fit, so a wrong key writes nothing. `cogmo web-token` prints the new login token; web sessions are unaffected.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| The command crashes before its commit, or a row fails to decrypt | every row under the old key | one transaction; fix the cause and rerun with the old key still configured |
| The command crashes after its commit | every row under the new key; the operator's configuration still names the old one | step 3 proceeds: boot refuses the old key, which is the signal to switch. Rerunning with the old key fails at the first row and writes nothing |
| The key is swapped without running the command | no secret decrypts; boot refuses to start | restore the old key: the rows are unchanged, and the refused boot wrote none |
| `cogmo serve` or a CLI secrets writer is live when the command runs | the command refuses | the writer lock is held in shared mode; a dead process holds nothing, since a session lock ends with its connection |
| A CLI secrets writer starts after the commit, before the operator switches the key | it writes nothing | its key check fails on the first existing row, as boot's does |
| Objects were encrypted under an earlier configuration and `S3_CLIENT_ENCRYPT` is now off | the command refuses | the bucket probe finds the envelope prefix; the refusal names the objects. **Residual:** the probe reads every object's first bytes, which at personal scale is seconds |
| A skill run the stop left at `started` or `dispatched` | its egress credential no longer verifies | the sweeper settles it ([skills-runs.md → Run failures](skills-runs.md#run-failures-confirmed)) |

### `_FILE` convention for Docker secrets

Standard Docker pattern (Postgres, MariaDB, Keycloak). For any env var `FOO`, if `FOO_FILE` is set, read the file contents and use as the value. Applied to `COGMO_MASTER_KEY`, `DATABASE_URL` and `HINDSIGHT_API_KEY` in `src/env.ts`; `cogmo seed` doesn't read the `DATABASE_URL` one (`todo.md`). The `TEMPORAL_TLS_*_FILE` variables are not this convention: each is a path the connection reads, with no inline form. Extensible to any env var.

### Internal service credentials `[confirmed]`

Hindsight and Temporal credentials are **env vars, not `secrets` rows**: deployment configuration that must match what the server was started with, like `DATABASE_URL`.

| Service | Cogmo side | Server side | Boot check |
|-|-|-|-|
| Hindsight | `HINDSIGHT_API_KEY` (required) | `ApiKeyTenantExtension` + `HINDSIGHT_API_TENANT_API_KEY` | `checkHindsightAuth` |
| Temporal | `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` (one per deployment: workflow ids are namespace-wide, and Schedule reconciliation deletes the `cron:` Schedules it doesn't declare); for TLS `TEMPORAL_TLS`, `TEMPORAL_TLS_CA_FILE`, `TEMPORAL_TLS_SERVER_NAME`, and for mutual TLS (recommended) `TEMPORAL_TLS_CERT_FILE` + `TEMPORAL_TLS_KEY_FILE` | Frontend TLS, with `TEMPORAL_TLS_REQUIRE_CLIENT_AUTH` and a client CA kept to Cogmo's certificate and the server's own; or reachable from Cogmo's network only | `checkTemporal`: TLS handshake, namespace exists |

`checkHindsightAuth` fails boot if the server answers an unauthenticated request (the key would be ignored) or rejects Cogmo's key; `src/boot/checks.integration.test.ts` pins these premises against the pinned image. Dev and test Hindsight containers enforce a fixed key (`HINDSIGHT_TEST_API_KEY`), so every integration and e2e run uses the authenticated path.

Keys don't close every route — see `deploy.md` → Securing internal services. Temporal authenticates Cogmo by its TLS client certificate alone ([orchestration-temporal.md → Deployment](orchestration-temporal.md#deployment-confirmed)). `temporalTlsOptions` (`src/temporal/tls.ts`) builds the SDK's TLS options for the one connection the client and the worker share, on every path that connects; unset, the connection is plaintext. Certificates and the key are given only as files (`_FILE` names with no inline form), so the key never sits in the environment. The env schema refuses a certificate without its key and any TLS variable while `TEMPORAL_TLS` is off. Boot fails at once on a TLS file it can't read or that holds no certificate or key, a handshake either side rejects, and `PERMISSION_DENIED` or `UNAUTHENTICATED`. A dropped connection is retried, since a restarting server drops it too; a plaintext client meeting a TLS frontend looks the same, so it fails only at the deadline.

### Env lifecycle

| Context | `.env` loaded? | How env vars arrive |
|-|-|-|
| Production (Docker) | No — `src/env.ts` reads `process.env` only | `docker-compose.yml` `environment:`, Docker secrets via `_FILE` |
| Local dev | Yes — `pnpm dev`, `console` and `db:migrate` through `tsx --env-file-if-exists`, test setups through Node's `process.loadEnvFile` | `.env` file on disk (gitignored) |
| CI | No | Workflow `env:` block + `${{ secrets.* }}` |

`.dockerignore` denies everything and allows only what the Dockerfile copies, so no `.env` enters the build context.

## Boot-Time Blocking Policy `[confirmed]`

`cogmo serve` boot is staged (`bootstrapCore` → `bootstrapSandbox` → `bootstrapSkillRunner` → `bootstrapRuntime`, composed in `src/boot/`); each stage blocks only on work that the *first inbound request* genuinely needs. Slow or recoverable work is fire-and-forget with structured error logging.

**Stays blocking** (every later path depends on it):
- DB migrations and boot seeding, under the bootstrap advisory lock ([setup.md → Concurrent runs](setup.md#concurrent-runs))
- Master-key presence (`COGMO_MASTER_KEY` check)
- User + profile load
- Dependency probes — they fail loudly at deploy time and, against healthy dependencies, finish in well under a second.
  - **Where they run.** `checkUuidv7`, `checkS3KeyPair` and the Hindsight client-version check in `bootstrapCore`; `checkS3Bucket`, `checkHindsightAuth`, `checkHindsightVersion` and `checkTemporal` concurrently from `verifyDependencies` in `bootstrap` (`cogmo serve`, integration harness). `checkTemporal` opens the connection boot then keeps, and a missing namespace is a deterministic verdict. `migrate-memories` and `backfill` run the two Hindsight checks too, and `model refresh`, `turn resume` and `turn abandon` run `checkTemporal` before they send anything, and connect to nothing when they have nothing to send; `temporal rebuild` runs it before it records anything; other one-shot CLIs run none.
  - **Policy.** A deterministic verdict (rejected key, unkeyed server, version out of range, missing or wrong-region bucket, half-set S3 key pair) fails at once. Anything else is retried with backoff for up to `BOOT_PROBE_DEADLINE_MS` (60 s) per check, each attempt capped at `BOOT_PROBE_ATTEMPT_TIMEOUT_MS` (5 s), then boot fails closed with the last reason. The first failure cancels the other checks. Classification and retry mechanics: `src/boot/checks.ts`.
- What can refuse a boot before or beside the probes: a sandbox daemon that can't isolate tasks (`checkSandboxDaemons`, before any migration), unfinished work this release can't carry over, the skills repo's layout and toolchain, and a Temporal namespace other than the recorded one ([temporal-rebuild.md](temporal-rebuild.md))
- Channel adapter startup (`startChannels`) — without channels open we can't receive anything
- The Temporal worker (`startTemporalWorker` in `src/boot/temporal.ts`): Schedules reconciled with the registry, then the worker started. `serve` starts it after `bootstrap` returns, so after the stores, the persisted model catalog and the channel adapters, and before the web UI and the connector server. A worker that fails later ends `serve`.

**Fire-and-forget at boot**:
- `reconcileCrashedInstances` — wrapped by `scheduleReconcileCrashedInstances` in `src/boot/sandbox.ts`. Reaping orphans from prior instances is recovery work; the per-minute reaper (`src/sandbox/reaper.ts`) and per-task TTL deletes cover ongoing orphans, so the boot pass only catches what the periodic reaper would catch on its next tick.
- The skills egress proxy, when it is on. It waits for a lock another `serve` may hold, and a skill's request fails until it listens ([skills-egress.md → Egress proxy](skills-egress.md#egress-proxy)).

**Already lazy**:
- `mcpRegistry.start()` — declared as a no-op; MCP connections happen on first tool call via the connection pool.
- Skill warm pool (`ContainerWorkerPool.create`) — pool is constructed lazily inside `SkillRunnerImpl` on the first container-tier invocation, so the eager `min` worker spawn never blocks boot.

**Principle.** Block on what the first request needs and what a healthy dependency answers in well under a second; a dependency that is down or undecided holds boot for about one probe deadline before boot fails. Defer the rest with a `Promise<void>` that logs on both fulfilment and rejection (structured, includes the subsystem label) and clears any in-flight cache on rejection so the next caller retries instead of inheriting a poisoned state. Never silently swallow a deferred failure — operators read logs to discover state.

## Shutdown `[confirmed]`

`runServe` (`src/boot/serve.ts`) owns `SIGTERM` and `SIGINT` from its first line. It runs until a signal arrives or the Temporal worker ends, then tears down; a signal while it is still starting does the same. There is no drain ahead of the teardown: a workflow resumes from its history, and an activity cut short is retried while it has attempts left. A second signal ends the process by its default action.

The teardown runs in this order (`src/boot/shutdown.ts`), each step finishing before the next starts:

1. **Owed-event relay.** Waits up to 3 s for the pass in flight and abandons a publish still running then, whose rows stay pending for the next process ([owed-events.md → Relay](owed-events.md#relay-confirmed)). First, so no pass starts a publish once the Temporal connection closes.
2. **Web server and Temporal worker**, concurrently, so no request or activity reaches a stopped dependency.
   - **Web server** (`close(drainMs)` in `src/web/server.ts`). End every chat stream cleanly: the browser reconnects to the next process either way, and a clean end avoids a network error. Then `close()`, which refuses new connections, while idle keep-alive connections are closed every 50 ms as their requests finish. A request still in flight after 3 s has its connection closed (`closeAllConnections()`, called after `close()` as Node's docs recommend). Last, wait for the session closes the ended streams started.
   - **Temporal worker.** Stops polling, gives activities in flight 5 s (`shutdownGraceTime`), then cancels what is left and waits for the worker to stop. A workflow it was running resumes on the next process from its history; an activity attempt it cut short is retried if the activity has attempts left, and fails to its workflow otherwise.
3. **Liveness** tick, so a tick while the adapters stop can't log their `stopped` as a recovery.
4. **Connector server** (`close()` in `src/connector/server.ts`). Ends every connector session with `UNAVAILABLE`, then closes the server and every HTTP/2 connection, destroying any whose streams are still open after 2 s. It runs after the worker's stop, so an activity that finished inside the stop grace has received its `FinishJob` ([connectors.md → Serving](connectors.md#wire-contract-confirmed)).
5. **Channel adapters**, concurrently. Telegram confirms the update offset past every update it handled, so none is redelivered on restart.
6. **Coding progress streams.** Stops the sweep timer ([coding-delegation.md → Progress stream](coding-delegation.md#progress-stream-confirmed)).
7. **MCP** connection pool.
8. **Skills pool.** Disposes the container-tier warm pool, tearing its containers down ([skills-runtime.md → Sizing](skills-runtime.md#sizing-confirmed)).
9. **Sandbox.** On local-Docker this closes the socket proxy, which ends every connection a task opened through it, hijacked streams included.
10. **Skills egress proxy**, when it is on. Stops listening, cuts its connections and gives its lock up ([skills-egress.md → Egress proxy](skills-egress.md#egress-proxy)). After the skills pool and the sandbox, whose skills send through it.
11. **Instance row.** Sets `cogmo_instances.stopped_at` ([sandbox.md → Data Model](sandbox.md#data-model-confirmed)). Skipped when the skills pool or sandbox step didn't finish: the next boot reaps the containers of instances never marked stopped, so it reaps what they left.
12. **Temporal connection**, which the worker and the publisher share. Last, since every step before it may publish. Skipped when the worker didn't stop, which still uses it.

A step that overruns or throws doesn't stop the next, and `serve` logs each step's outcome and exits 0 regardless: the process did stop, and the log says what didn't. The exception is a Temporal worker failure, which `serve` rethrows after the teardown, so the process exits non-zero.

**Time budget.** At most 48 s: 3 s for the relay; 10 s for the web server (3 s drain plus 5 s) and the worker (5 s grace plus 5 s) together; and 5 s each for the connector server, the adapters, MCP, the skills pool, the sandbox, the instance row and the Temporal connection. With the skills egress proxy on, its step adds 5 s, so 53 s. The liveness and coding-stream steps are synchronous. Docker's default stop grace is 10 s, after which it sends `SIGKILL`, so cogmo's container sets a longer one: `--stop-timeout 60` (`stop_grace_period: 60s` in compose). A teardown cut by `SIGKILL` leaves what the next boot cleans up ([deploy.md → Stopping](../deploy.md#stopping)).

**Accepted residual.** A one-shot command's publisher (`withPublisher`) closes its Temporal connection when the command's callback settles, so a callback that rejects while a sibling send is still in flight closes the connection under that send.

## Image processing `[confirmed]`

`sharp` normalizes inbound images ([transport/attachments.md](transport/attachments.md)). It is a runtime dependency with native code: libvips and its codecs ship as prebuilt binaries in `@img/sharp-linux-{x64,arm64}` and `@img/sharp-libvips-linux-{x64,arm64}`. They suit `node:26-trixie-slim` on both platforms the runtime image builds for: glibc 2.28 or later, and SSE4.2 on x64. No Debian package is added. Loaded, it costs about 20 MB on disk and 24 MB of resident memory (measured).

- **Optional dependencies.** sharp's platform packages are optional dependencies, so the runtime stage deploys with `--prod` alone, never `--no-optional`: without them sharp fails to load with `ERR_DLOPEN_FAILED`. Declaring them as regular dependencies wouldn't help, since each still finds libvips through its own optional link, and every platform's binary would ship. `optional-deps.test.ts` pins what the production graph reaches only through optional edges, and fails when a dependency bump adds one.
- **Boot check.** `bootstrapCore` loads sharp, applies the loader allowlist and round-trips a 1 × 1 JPEG (`checkImageRuntime`), so an image without the binary fails its first boot, not its first photo. sharp loads lazily, so a missing binary fails that check with an explanation rather than the process with `ERR_DLOPEN_FAILED` at import.
- **Allocator.** The runtime image sets `MALLOC_ARENA_MAX=2`, which sharp recommends on glibc without jemalloc to limit fragmentation. With it set, sharp's default is a thread per core, so `image-runtime.ts` calls `sharp.concurrency(1)`.

How the codecs are patched and confined: [transport/attachments.md](transport/attachments.md#security-confirmed) → Security.

## Deployment `[confirmed]`

A deployment runs one Docker image, `cogmo`: the Node.js process and the built web UI. Each release publishes it with the two images its sandbox starts, `cogmo-devbase` for coding tasks and `cogmo-skills` for container-tier skills, at the same version. Each is a manifest list for `linux/amd64` and `linux/arm64`, so an ARM host runs all three natively. How they are built, tested and tagged: [ci.md → Publishing](ci.md#publishing-confirmed). The deployment needs the services in [Runtime Requirements](#runtime-requirements-confirmed). [deploy.md](../deploy.md) is the install guide.

Going back past the [cutover](orchestration-temporal.md#cutover-proposed) to Temporal takes a restore of the database and the skills repo together, and only until the cutover reaches `done`: after that, fix forward, since a restore would lose the work admitted since. Going back past migration `0122_drop_conversation_contradiction_marker` takes a database restore too. So does going back to 3.0.0 once `0130_coding_author_runs_code` has run: 3.0.0 starts, but can't add a coding repo ([deploy.md](../deploy.md#upgrading-from-300)). A restored database can still be newer than an older build expects, which the next two sections cover.

### Rolling back the epoch reason

Before starting a build older than migration `0084_transcript_head_epoch_reason` on a database that has it, run `ALTER TABLE system_prompt_snapshots ALTER COLUMN reason DROP NOT NULL;`: the older build opens epochs without a `reason`. Before starting a build that has the migration again, stop the older one, run the migration's own backfill with `AND "s"."reason" IS NULL` added to its outer `WHERE`, so it leaves the recorded reasons alone, and restore NOT NULL.

### Rolling back the Observer's turn cursor

This applies to 2.15.0 alone, on a database that has migration `0081_turn_observations`. An older release reads a column that `0078_steering_rule_status` dropped, so it needs a backup from before that migration. Before starting 2.15.0, run `UPDATE steering_rules SET contradicted_in_turn_id = NULL WHERE status = 'learning';`. That build graduates a rule without clearing the column, so a rule that still carries a turn marker would fail `chk_steering_rules_lifecycle`. The cost: a learning rule loses the record of its earlier contradiction, so the next one resets it again and doesn't retire it.

## Monitoring `[confirmed]`

Cogmo exports OpenTelemetry metrics and traces over OTLP, and logs if asked, when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and nothing otherwise. [deploy.md](../deploy.md) lists what it exports, and [liveness.md](liveness.md) what to alert on. Temporal's own metrics cover task-queue backlog and workflow latency. LLM call counts, latency and errors, the count and latency of `retain`, `recall` and `reflect`, the number of conversations and messages per conversation have no metric (`todo.md`).

## Temporal's UI (optional)

Temporal's own UI (`temporalio/ui`) shows workflows, Schedules and failures. It authenticates nobody unless its OAuth sign-in is on (`TEMPORAL_AUTH_ENABLED`), so without that it stays on a private network. Cogmo doesn't need it.

## Scaling Triggers `[proposed]`

| Signal | Action |
|-|-|
| RAM pressure or swap | Move to larger host or optimise |
| API costs unsustainable | Evaluate local inference for background tasks |
| pgvector index > 1GB | Evaluate dedicated vector store |
