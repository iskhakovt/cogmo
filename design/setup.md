# Guided Setup `[confirmed]`

Interactive first-run wizard and re-runnable settings flow.

## Problem

A fresh cogmo deployment requires configuring LLM provider credentials, optionally adding a Telegram channel, and seeding default data. Today this is manual — edit env vars, run `seed`, manually `INSERT INTO channels`. The wizard replaces this with a single CLI command that validates credentials, writes to the DB, and confirms the system is ready.

## Scope split

The wizard handles **infrastructure** only — providers, channels, credentials. User facts (name, timezone, preferences) are handled by the agent's existing `ONBOARDING` prompt, which shows while no core-memory block is visible to the turn, except in a third-party profile ([memory.md](memory.md#what-the-model-sees)). This follows the ecosystem consensus (OpenClaw, Letta, GPT Builder): wizards configure infrastructure, agents learn about users through conversation.

## UX contract

### Entry points

```bash
cogmo setup                   # interactive wizard
cogmo setup --reset secrets   # re-enter all credentials
cogmo setup --reset channels  # remove all channels, re-add
cogmo setup --reset all       # full reset (keeps migrations)
cogmo setup --non-interactive # CI/IaC: reads COGMO_* env vars, exits non-zero on missing
cogmo gen-key                 # print a fresh master key to stdout
```

### Interactive flow

The wizard is a linear sequence of steps. Each step:
1. Shows current state (secrets masked: `sk-ant-...XYZA`)
2. Offers **Keep / Modify / Skip** (Skip only for optional steps)
3. On Modify: prompts for new value, validates against the live provider, saves to DB on success
4. On validation failure: shows the error, re-prompts. Never saves an invalid credential.

| Step | Required? | Validation |
|-|-|-|
| Master key present in env | Yes | `COGMO_MASTER_KEY` or `_FILE` set |
| Database connection | Yes | `SELECT 1` |
| Migrations | Yes | Drizzle's own check |
| Default user + profile | Yes | Row count → idempotent seed |
| LLM provider (type + API key) | Yes (at least one) | `GET /v1/models` or Anthropic equivalent |
| Pick at least one model for the provider | Yes | Discovered via `/v1/models`, surfaced via searchable `autocomplete` picker. OpenRouter responses include inline `context_length` / `max_completion_tokens` that flow straight into the row override; other providers fall back to the bundled LiteLLM snapshot at resolver time. Custom endpoints that don't expose `/v1/models` (or return 404) fall back to free-form text input. External-API failures prompt `retry / skip / abort` rather than auto-advancing. |
| Loop: add another model for this provider? | No | Same picker; defaults to "no" |
| Tavily API key | No | Ping Tavily endpoint |
| OpenRouter key for web_answer | No | Ping endpoint |
| Hindsight URL | Yes | `GET /health` |
| S3 storage | No (defaults work for dev) | `headBucket` |
| Telegram channel | No | `getMe` → "Connected as @bot_username" |
| Telegram allowlist | If Telegram added | Parse comma-separated user IDs |
| GitHub identity (PAT + SSH signing key) | No (required for coding-delegation) | `GET /user`; SSH keypair generated locally |
| Summary | — | Live ping each component |

### Inline help

Each credential step includes the exact click path to obtain the value:

```
Anthropic API Key
  Visit https://console.anthropic.com/
  → Settings → API Keys → Create Key
  We recommend naming it "cogmo"

Telegram Bot Token
  Message @BotFather on Telegram → /newbot → follow prompts
  The token looks like: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz

Your Telegram User ID
  Message @userinfobot on Telegram — it replies with your numeric ID
```

### Re-runnable behavior

The wizard is **not a one-shot first-run gate**. It's a settings flow that happens to be the first thing you run on a fresh deployment. Running it again on an existing deployment lets you add a channel, rotate an API key, or change the LLM provider — same steps, same validation, same persistence path.

`--reset` scopes control what gets wiped before re-prompting:
- `secrets` — delete all `secrets` table rows. Re-prompts for every credential.
- `channels` — delete all channel rows and their `user_identities`. Re-prompts for Telegram etc.
- `all` — both of the above plus removes the user and profile (full re-seed).

### Non-interactive mode

For CI, IaC, or Docker entrypoint scripts. Reads from env vars with the `COGMO_` prefix when the value is a **credential** (seeded into the encrypted `secrets` table on first boot and not read again — `COGMO_LLM_API_KEY`, `COGMO_GITHUB_PAT`, etc.). **Operator config** values that the runtime keeps reading from the environment keep their upstream-tool name — these are not seeded, not encrypted, and consulted on every boot.

| Env var | Maps to | Required |
|-|-|-|
| `COGMO_LLM_PROVIDER_TYPE` | Provider type (`anthropic` \| `openrouter` \| `openai` \| `custom`) | Yes |
| `COGMO_LLM_API_KEY` (+ `_FILE`) | Provider API key | Yes |
| `COGMO_LLM_BASE_URL` | Provider base URL (required when type is `custom`) | Optional |
| `COGMO_LLM_MODEL` | Model id to route to this provider. Defaults to the seeded profile's model when omitted, preserving the legacy "wire the provider, leave the model alone" flow. | Optional |
| `COGMO_LLM_CONTEXT_WINDOW` | Explicit context window override stored on the routing row. Omit to let the resolver fall through to the bundled LiteLLM snapshot → conservative default. | Optional |
| `COGMO_LLM_MAX_OUTPUT_TOKENS` | Explicit max-output-tokens override on the routing row. Same fallback semantics. | Optional |
| `COGMO_LLM_CACHE_DIALECT` | Caching hints the endpoint takes (`openrouter` \| `openai` \| `xai` \| `none`), stored as `llm_providers.attrs.cacheDialect`. Omit to take `openrouter` for the `openrouter` type and derive it from the base URL's host otherwise; set it for an endpoint behind a proxy. Rejected for `anthropic`. See [prompt-caching.md](prompt-caching.md) → Adapter mapping. | Optional |
| `COGMO_TELEGRAM_BOT_TOKEN` (+ `_FILE`) | Telegram bot token | Optional |
| `COGMO_TELEGRAM_ALLOWED_USERS` | Comma-separated Telegram user IDs | Required with token |
| `COGMO_TAVILY_API_KEY` (+ `_FILE`) | Tavily API key | Optional |
| `COGMO_FAL_API_KEY` (+ `_FILE`) | fal.ai image generation key | Optional |
| `COGMO_GITHUB_PAT` (+ `_FILE`) | GitHub identity bundle PAT (validated against `GET /user`); SSH keypair generated locally | Optional (required for coding-delegation) |

Every secret-bearing input supports the `_FILE` convention (Docker-style — point at a file, contents used as the value).

Validation matches the interactive wizard: `/v1/models` for LLM keys, `getMe()` for Telegram, Tavily search ping. Every credential is validated *before* any DB write — a failure at any step aborts the run with a listing of failed inputs, leaving the DB untouched. fal.ai has no cheap ping endpoint; errors surface on first use.

Re-running is idempotent: an existing provider row with the same name is replaced, an existing Telegram channel is replaced with the new credentials and allowlist. Use `--reset secrets` / `--reset channels` / `--reset all` for explicit wipes.

Exits 0 on success, non-zero on missing required env vars or validation failures. No prompts.

**Status:** `[confirmed]`. Implemented in `src/setup/non-interactive.ts`. See `src/setup/env.ts` for the Zod schema.

### Post-setup CLI

Provider and model management after first-run lives in dedicated subcommands so operators don't have to re-run the whole wizard to add a single model:

| Command | Purpose |
|-|-|
| `cogmo provider add <type> <name> <api-key> [base-url] [--cache-dialect <dialect>]` | Register a new provider. Validates the key the same way the wizard does. `--cache-dialect` overrides the default dialect, as `COGMO_LLM_CACHE_DIALECT` does, and is rejected for `anthropic`. A taken name exits 1 and writes nothing, the existing provider's key included. |
| `cogmo provider list` | Show registered providers (name, type, base URL, cache dialect). |
| `cogmo provider set <name> --cache-dialect <dialect>` | Change an OpenAI-compatible provider's cache dialect in place, keeping its `model_providers` rows. Rejected for `anthropic`. Takes effect on restart. |
| `cogmo provider remove <name>` | Delete a provider; cascades to its `model_providers` rows. |
| `cogmo secrets set <name>` | Replace a stored credential in place, or store a new one for a skill, or for a tool server whose config names it ([infrastructure.md → Replacing a secret](infrastructure.md#replacing-a-secret-confirmed)). |
| `cogmo profile list`, `cogmo profile tools <profile> [<tool>...]` | Show the profiles, and show or replace one's tool set, org profiles included ([deploy.md → Profiles](../deploy.md#profiles)). |
| `cogmo profile private <profile> [--yes]` | Mark a profile private, for good; without `--yes`, say what would change ([agents.md → Private Profiles](agents.md#private-profiles-confirmed)). |
| `cogmo mcp private <server>` | Offer a tool server's tools only to private profiles that name it, and its secrets to no skill ([mcp.md → Private servers](integrations/mcp.md#private-servers-confirmed)). |
| `cogmo model add <id> --provider <name> [--context N --max-output N --position N --effort LEVEL]` | Insert a routing row. `--context` / `--max-output` override the bundled LiteLLM defaults; omit to let the resolver pick. `--effort` sets a Claude model's effort on an Anthropic provider and is rejected for the others ([providers.md](providers.md#effort-confirmed)). A model already routed to the provider, a taken position, or a provider removed meanwhile exits 1, as does an add without `--position` when the position after the model's highest is past the `integer` range. |
| `cogmo model set <id> --provider <name> <change>` | Change one setting of a routing row, keeping the row: `--extra-body '<json>'` or `--clear-extra-body` on an OpenAI-compatible provider, `--effort LEVEL` or `--clear-effort` on an Anthropic one. Takes effect on restart. |
| `cogmo model list [--model <id>] [--provider <name>]` | Show routing rows with effective limits and source (`db`/`litellm`/`default`). |
| `cogmo model remove <id> [--provider <name>]` | Remove one row or every row for the model. |

The `provider` and `model` CLIs share their domain functions with the wizard (`src/agent/provider/add-provider.ts`, `src/agent/provider/add-model-routing.ts`) — the wizard is a thin interactive front-end over the same code path.

### Library

`@clack/prompts` — modern CLI TUI with masked input, spinners, confirm prompts, multi-select, and (new) `autocomplete` for searchable pickers used by the model step. ~30 KB, MIT.

## What the wizard does NOT do

- **Write `.env` or any file.** All output goes to the encrypted DB via the secrets and transport stores.
- **Collect user facts.** Name, timezone, preferences come from the agent-led `ONBOARDING` flow during the first conversation.
- **Replace env for infrastructure.** `DATABASE_URL`, `COGMO_MASTER_KEY`, `TEMPORAL_*`, ports — these stay as env vars. The wizard reads them but doesn't set them.
- **Provide a web UI.** CLI only. A future web settings page would read/write the same stores.

## Persistence

The wizard writes to three stores, all DB-backed:

| Store | What the wizard writes |
|-|-|
| `secrets` (see [infrastructure.md](infrastructure.md)) | Encrypted API keys (LLM provider, Tavily, OpenRouter) |
| `llm_providers` (see [providers.md](providers.md)) | Provider config rows (type, base_url, secret FK, validation status) |
| `channels` + `user_identities` (see [transport/overview.md](transport/overview.md)) | Channel rows with encrypted credentials, identity rows for allowlist |

The wizard never constructs providers or starts adapters — it only persists config. Bootstrap reads the config on the next startup (or restart).

## Fresh install detection

Two-layer check, no dedicated marker table:

1. **Migration state:** Drizzle's `__drizzle_migrations` table. `migrate()` is idempotent — always safe to run.
2. **Bootstrap state:** `SELECT EXISTS(SELECT 1 FROM users)`. If false → fresh install. `migrateAndSeed` seeds it before the wizard starts.

## Concurrent runs

`cogmo serve`, `cogmo seed` and `cogmo setup` migrate and seed, and `pnpm db:migrate` migrates, under one session-level advisory lock (`bootstrapLock`, `src/db/bootstrap-lock.ts`), taken on a reserved connection before any transaction opens, so concurrent runs migrate one at a time and each sees what the previous holder seeded. The lock needs a pool of at least two connections, and refuses a smaller `max` before taking it. A `max` from the URL or `PGMAX` counts as its number, rounded up; one that isn't a number opens no connection, so the lock refuses it too. `cogmo setup` holds it across migrate, `--reset` and the default seed, and again around the wizard's skills-repo init, not across the interactive prompts. The default profile's insert is also keyed on `uq_profiles_user_name`, and the direct and web channels' on `uq_channels_fixed_type`.
