# Store Pattern

Each domain module owns its DB access in a `store/` subdirectory:

- **`<module>/store/schema.ts`** — Drizzle table definitions owned by this module (a large module splits them into `store/schema/*.ts` behind a `schema.ts` barrel, as `agent/store/` does)
- **`<module>/store/index.ts`** — Store interface + implementation. All DB reads/writes go through this. A large store keeps its queries in per-table files beside it, as `agent/store/` does.
- **`src/db/schemas.ts`** — Barrel file re-exporting all module schemas (for drizzle-kit migrations only)

| Store | Tables |
|-|-|
| `agent/store/` | users, profiles, profile_classes, custom_compartments, conversations, aliases, messages, turns, turn_inputs, turn_iterations, turn_tool_results, conversation_summaries, turn_contexts, system_prompt_snapshots, steering_rules, core_memory_blocks, evolution_events, turn_observations, pending_memories, scheduled_tasks, scheduled_task_fires, sub_agents, voice_config, llm_providers, model_providers, image_providers, image_models, orchestration_cutovers |
| `agent/coding/store/` | coding_repos, coding_tasks, coding_leftovers |
| `agent/model-catalog/store/` | model_catalogs |
| `agent/pipeline/store/` | pipeline_definitions, pipeline_runs |
| `transport/store/` | channels, channel_sessions, inbound_messages, chat_default_profiles, boundary_pending, user_identities, attachment_originals, direct_clients, direct_replies, direct_reply_cursors, reply_deliveries |
| `mcp/store/` | mcp_servers, mcp_server_tools |
| `sandbox/store/` | cogmo_instances, containers, networks, volumes |
| `secrets/store/` | secrets |
| `serve/store/` | serve_instances, serve_heartbeats |
| `skills/store/` | skills, skill_deploys, skill_runs, skill_run_messages, skill_context_calls, skill_register_sessions, skill_egress, egress_ca_generations, skills_repo_layout, skills_repo_mirror, skill_drafts |
| `web/store/` | web_sessions |
| `connector/store/` | connectors |
| `temporal/store/` | owed_events |

**Interface boundary, not table boundary.** A store implementation can import schemas from any module — JOINs and cross-table transactions are fine. Consumers depend on the store interface and mock it in tests. The schema defines ownership (who creates/migrates the table); the interface defines access (who can read/write what).

**Stores are stateless query objects; methods take `tx` first.** Every Drizzle store implementation has no constructor (or only the encryption key, for `DrizzleSecretsStore`) — `new DrizzleAgentStore()`. Each method takes `tx: Transaction` (exported from `src/db/index.ts`) as its first parameter and operates on `tx` directly with no internal `runInTx` wrapper. Callers own the unit-of-work boundary: pass a `Transactor` (`<T>(cb: (tx: Transaction) => Promise<T>) => Promise<T>`) into deps and wrap each call (or set of calls) in `runInTx(async (tx) => store.method(tx, args))`. Composing reads across stores — the original motivation — becomes natural: open one tx, call into multiple stores. Tests get `tx` from `createTestDatabase()`'s `{ db, tx, close }` return; unit tests use `await tx((trx) => store.method(trx, args))`. Mock-based tests use a sentinel-tx token: `const FAKE_TX = { __mockTx: true } as never; const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);` — assertions on call args use `expect.anything()` for the tx position.

**Use cases live in domain folders, named after the action.** When a workflow composes multiple store calls inside one tx (the common case as soon as anything non-trivial talks to two stores), put it in a kebab-case file under the relevant domain folder — `src/agent/conversation/load-conversation-context.ts`, `src/agent/conversation/compact-conversation.ts`, etc. Single async function per file: `async function loadConversationContext(deps, args) { ... }`. `deps` carries the `Transactor` plus the store interfaces the use case touches; `args` carries per-call inputs. Tests pass a fake `deps`. No `Service` class to wrap them in — the file IS the use case. The existing `Service` interface in `src/agent/service.ts` is unrelated: that's the per-conversation tool execution context (memory, files, coreMemory ACL boundary), not an application-service layer.

**Default isolation is REPEATABLE READ.** `transactor(db)` wraps every call in `db.transaction(cb, { isolationLevel: "repeatable read" })` and retries a `40001 serialization_failure` up to twice (3 attempts) before surfacing it to the activity's retry policy. That retry is `essential`: `RETRY_DISABLED`, which switches transport retries off in tests, leaves it on. Snapshot isolation per tx — every statement in a `runInTx` block sees one snapshot, taken by the block's first statement. Compose reads across stores freely; no per-statement-snapshot reasoning required. Predicate races (two transactions both reading `count < cap`, or both reading "no row" and inserting) are *not* caught: snapshot isolation doesn't predicate-lock, and two plain inserts conflict with nothing. Enforce them in the database; don't reach for SERIALIZABLE:

- a unique index (partial, or NULLS NOT DISTINCT where null is a key) written through `ON CONFLICT DO UPDATE` with a no-op SET ([Keyed inserts](#keyed-inserts)); a partial index needs a matching `targetWhere`; or
- an advisory lock taken *before* the snapshot: a session lock ahead of `BEGIN` (`bootstrapLock` in `src/db/bootstrap-lock.ts`), or `pg_advisory_xact_lock` in a READ COMMITTED transaction (which `transactor` doesn't open).

`pg_advisory_xact_lock` inside a REPEATABLE READ transaction does not prevent them: the statement that waits for the lock takes the snapshot, so the loser still reads the state from before the winner's commit. It converges only if the loser then writes a row the winner changed, which raises `40001` for the transactor to retry.

The exception is admission caps: at single-user scale their residual race is benign, and the cap-exceeded-by-1 case is documented at the relevant call sites. SERIALIZABLE is reserved for future hard-invariant paths (none today).

## Keyed inserts

No transaction spans Postgres and Temporal's history, so a crash after the commit and before the result is recorded leaves the activity's outcome unknown, and an activity with attempts left may repeat the write. A repeatable write that isn't idempotent by itself takes an idempotency key from its caller, under three constraints:

- **Derive it from durable state**: a row's id, the workflow id, a position in workflow state (turn, iteration, position). Never from what the model mints (`tool_use_id`), a clock or a fresh uuid.
- **Key the request, not the slot.** Where the model may decide again, a different call can land at the same coordinates, so the key includes a canonical digest of the call's name and arguments (`toolCallKey`, `src/agent/loop.ts`).
- **A recovery resumes the remaining phases; it does not assume the request finished.** The first attempt may have died between two side effects, so returning early on "the row already exists" trades a duplicate for a permanent stall. Track a recovery point, or make the later phases independently idempotent. Reference: `planGateEmission` (`src/agent/coding/plan-gate.ts`), where an `already_approved` row still owes the `coding/task/plan-approved` event, the only trigger of `coding-task-execute`.

Store the key under a unique constraint or index and write through `ON CONFLICT DO UPDATE` with a no-op SET (a partial index needs a matching `targetWhere`). Where the caller must tell insert from recovery, `RETURNING … (xmax = 0)` does.

- **`40001`, not `23505`.** Under REPEATABLE READ, a conflict with a row committed after the loser's snapshot raises `40001` in either `ON CONFLICT` arm (`ExecCheckTupleVisible`, `nodeModifyTable.c`), and the transactor's retry lands on the winner's row. A plain `INSERT` raises `23505`, which the transactor does not retry, so against a unique key, read-then-insert "create if missing" is the bug.
- **`DO UPDATE` over `DO NOTHING`**, because one statement returns the row from either arm; the cost is a row version and a row lock per recovery. `xmax` is nonzero on the conflict arm because the arm's row lock carries into the new version, an undocumented heap detail that `keyed-insert.integration.test.ts` and `admin-store.integration.test.ts` pin on the real driver.
- **Nulls-distinct** leaves callers without retry semantics unaffected.

Reference: `coding_tasks.idempotency_key` + `insertOrRecoverTask`, `scheduled_tasks.idempotency_key` + `createOrRecoverScheduledTask`, `skill_runs.idempotency_key` + `startOrRecoverRun`, and `coding_repos.name` + `insertOrRecoverRepo` for an auto-managed row.
