# Guided Setup `[confirmed]`

Interactive first-run wizard and re-runnable settings flow.

## Problem

A fresh deployment needs LLM provider credentials, perhaps a Telegram channel, and default data. One command checks the credentials and writes them to the database.

## Scope split

The wizard handles **infrastructure** only — providers, channels, credentials. User facts (name, timezone, preferences) are handled by the agent's existing `ONBOARDING` prompt, which shows while no core-memory block is visible to the turn, except in a third-party profile ([memory.md](memory.md#what-the-model-sees)). This follows the ecosystem consensus (OpenClaw, Letta, GPT Builder): wizards configure infrastructure, agents learn about users through conversation.

## UX contract

### Entry points

```bash
cogmo setup                   # interactive wizard
cogmo setup --reset secrets   # re-enter all credentials
cogmo setup --reset channels  # remove every channel but Direct, re-add
cogmo setup --reset all       # both of the above; keeps users and profiles
cogmo setup --non-interactive # CI/IaC: reads COGMO_* env vars, exits non-zero on missing
cogmo gen-key                 # print a fresh master key to stdout
```

### Interactive flow

The wizard is a linear sequence of steps. Most name what is configured and offer to keep, add or replace it (the Tavily and fal.ai prompts don't say whether a key is stored), and an optional one can be skipped. A credential with a live check is checked first. A Telegram, Tavily or GitHub one that fails is not stored, and the wizard moves on. Reconfiguring Telegram replaces the channel, in one transaction, only once the new token has passed and the user ids are entered; until then the old one stays with its token, allowed accounts and sessions. The LLM provider, Claude Code token and voice steps can save one that failed (the provider is stored before the check's result is shown, `todo.md`). fal.ai and image-provider keys get no live check.

Before the first step, the wizard needs the master key and the environment `cogmo serve` needs, migrates the database and seeds the default user, profile and channels.

| Step | Required? | Check |
|-|-|-|
| LLM provider (type + API key) | Yes (at least one) | `GET /v1/models` or Anthropic's equivalent |
| Models for the provider | To use the provider; setup can finish without one | Picked from the provider's own list, in a searchable picker, one at a time. OpenRouter's list includes the limits, which are written to the routing row; for other providers they resolve later ([providers.md](providers.md#limits-resolution)). An endpoint without `/v1/models` takes a typed id. A failed listing offers `retry / skip / abort`. |
| Telegram channel and allowlist | No | `getMe` → "Connected as @bot_username"; the allowlist is comma-separated user ids |
| Tavily API key | No | One search |
| fal.ai key | No | None |
| Image providers and models | No | None ([image-generation.md](image-generation.md#adding-a-provider-via-the-wizard)) |
| Voice | No | One TTS call; STT isn't checked ([voice.md](voice.md#configuration-confirmed)) |
| GitHub identity (PAT + SSH signing key) | For coding | `GET /user`; the SSH keypair is generated locally, of a [type the operator picks](coding-delegation.md#signing-key-types). Once stored, the PAT or the key can be replaced alone |
| Claude Code token | For coding | Its shape and one request |
| Skills repo remote | No | The transfer itself: the remote's `main` is adopted, or the local one published |
| Hindsight | Warns only | `GET /health` |
| Summary | — | Lists what is stored; checks nothing |

`web_answer` has no step: it uses the LLM provider named `openrouter`.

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

The wizard is a settings flow, not a one-shot gate: running it again adds a channel or changes the LLM provider, through the same steps and checks. To replace a key alone, use `cogmo secrets set`: the wizard's "Replace" on the LLM step deletes every provider with its model routes.

`--reset` scopes control what gets wiped before re-prompting:
- `secrets` — delete every `secrets` row and the egress CA's generations, and prompt for every credential again. It fails while a provider, image provider or voice config still references a secret (`todo.md`).
- `channels` — delete every channel but the Direct one, with their identities, sessions and inbound messages. The seed recreates the web channel. It fails once an identity on a deleted channel has approved a skill, as replacing Telegram in the wizard does (`todo.md`).
- `all` — both of the above.

### Non-interactive mode

For CI, IaC, or Docker entrypoint scripts. Reads from env vars with the `COGMO_` prefix when the value is a **credential** (stored in the encrypted `secrets` table by this command, and not read by `cogmo serve` — `COGMO_LLM_API_KEY`, `COGMO_GITHUB_PAT`, etc.). **Operator config** values that the runtime keeps reading from the environment keep their upstream-tool name — these are not seeded, not encrypted, and consulted on every boot.

| Env var | Maps to | Required |
|-|-|-|
| `COGMO_LLM_PROVIDER_TYPE` | Provider type (`anthropic` \| `openrouter` \| `openai` \| `custom`) | Yes |
| `COGMO_LLM_API_KEY` (+ `_FILE`) | Provider API key | Yes |
| `COGMO_LLM_BASE_URL` | Provider base URL (required when type is `custom`) | Optional |
| `COGMO_LLM_MODEL` | Model id to route to this provider. Defaults to the seeded profile's model. | Optional |
| `COGMO_LLM_CONTEXT_WINDOW` | Explicit context window override stored on the routing row. Omit to let the resolver fall through to the live catalog, the bundled LiteLLM snapshot, then a conservative default. | Optional |
| `COGMO_LLM_MAX_OUTPUT_TOKENS` | Explicit max-output-tokens override on the routing row. Same fallback semantics. | Optional |
| `COGMO_LLM_CACHE_DIALECT` | Caching hints the endpoint takes (`openrouter` \| `openai` \| `xai` \| `none`), stored as `llm_providers.attrs.cacheDialect`. Omit to take `openrouter` for the `openrouter` type and derive it from the base URL's host otherwise; set it for an endpoint behind a proxy. Rejected for `anthropic`. See [prompt-caching.md](prompt-caching.md) → Adapter mapping. | Optional |
| `COGMO_TELEGRAM_BOT_TOKEN` (+ `_FILE`) | Telegram bot token | Optional |
| `COGMO_TELEGRAM_ALLOWED_USERS` | Comma-separated Telegram user IDs | With the token: each requires the other |
| `COGMO_TAVILY_API_KEY` (+ `_FILE`) | Tavily API key | Optional |
| `COGMO_FAL_API_KEY` (+ `_FILE`) | fal.ai image generation key | Optional |
| `COGMO_GITHUB_PAT` (+ `_FILE`) | GitHub identity bundle PAT (validated against `GET /user`); SSH keypair generated locally | Optional (required for coding) |
| `COGMO_GITHUB_SIGNING_KEY_TYPE` | Type of that keypair: `ecdsa-p384` (default) \| `ecdsa-p521` \| `rsa-4096` \| `mldsa44-ed25519`, which GitHub shows as unverified ([coding-delegation.md](coding-delegation.md#signing-key-types)) | Optional |
| `COGMO_GITHUB_SSH_PRIVATE_KEY` (+ `_FILE`) | Importing a signing key isn't supported (`todo.md`): refused beside a PAT, ignored without one | — |
| `COGMO_CLAUDE_CODE_OAUTH_TOKEN` (+ `_FILE`) | Claude Code token for coding tasks | Optional |

Every secret-bearing input supports the `_FILE` convention (Docker-style — point at a file, contents used as the value).

The LLM key, Telegram token, Tavily key and GitHub PAT are checked as in the wizard, *before* anything touches the database: a failure aborts the run before it migrates, resets or stores anything, and lists the inputs that failed. fal.ai's key and the Claude Code token get no live check, and an error shows on first use.

Re-running replaces what it sets, and loses what hangs on it (`todo.md`): the provider of the same name loses every model route but the one set here, the Telegram channel loses its sessions, and the GitHub identity gets a new SSH signing key to install. Replacing Telegram fails once one of its identities has approved a skill, and what the run stored before that stays.

Exits 0 on success, non-zero on missing required env vars or validation failures. No prompts.

### Post-setup CLI

Provider and model management after first-run lives in dedicated subcommands so operators don't have to re-run the whole wizard to add a single model:

| Command | Purpose |
|-|-|
| `cogmo provider add <type> <name> <api-key> [base-url] [--cache-dialect <dialect>]` | Register a new provider. Validates the key the same way the wizard does. The key is an argument, so it shows in the process list and the shell's history (`todo.md`). `--cache-dialect` overrides the default dialect, as `COGMO_LLM_CACHE_DIALECT` does, and is rejected for `anthropic`. A taken name exits 1 and writes nothing, the existing provider's key included. |
| `cogmo provider list` | Show registered providers (name, type, base URL, cache dialect). |
| `cogmo provider set <name> --cache-dialect <dialect>` | Change an OpenAI-compatible provider's cache dialect in place, keeping its `model_providers` rows. Rejected for `anthropic`. Takes effect on restart. |
| `cogmo provider remove <name>` | Delete a provider; cascades to its `model_providers` rows. |
| `cogmo secrets set <name>` | Replace a stored credential in place, or store a new one for a skill, or for a tool server whose config names it ([infrastructure.md → Replacing a secret](infrastructure.md#replacing-a-secret-confirmed)). |
| `cogmo profile list`, `cogmo profile tools <profile> [<tool>...]` | Show the profiles, and show or replace one's tool set, org profiles included ([deploy.md → Profiles](../deploy.md#profiles)). |
| `cogmo profile private <profile> [--yes]` | Mark a profile private, for good; without `--yes`, say what would change ([agents.md → Private Profiles](agents.md#private-profiles-confirmed)). |
| `cogmo mcp private <server>` | Offer a tool server's tools only to private profiles that name it, and its secrets to no skill ([mcp.md → Private servers](integrations/mcp.md#private-servers-confirmed)). |
| `cogmo mcp approve <server> <tool>` | Show all that changed in a tool since it was approved, and, with the `--revision` it prints, approve it ([mcp.md → Schema pins](integrations/mcp.md#schema-pins)). |
| `cogmo mcp trust <server>` | Let a stdio tool server's program run with Cogmo's own rights ([mcp.md → Trust model](integrations/mcp.md#trust-model-confirmed)). |
| `cogmo model add <id> --provider <name> [--context N --max-output N --position N --effort LEVEL]` | Insert a routing row. `--context` / `--max-output` override the catalog's limits; omit to let the resolver pick. `--effort` sets a Claude model's effort on an Anthropic provider and is rejected for the others ([providers.md](providers.md#effort-confirmed)). A model already routed to the provider, a taken position, or a provider removed meanwhile exits 1, as does an add without `--position` when the position after the model's highest is past the `integer` range. |
| `cogmo model set <id> --provider <name> <change>` | Change one setting of a routing row, keeping the row: `--extra-body '<json>'` or `--clear-extra-body` on an OpenAI-compatible provider, `--effort LEVEL` or `--clear-effort` on an Anthropic one. Takes effect on restart. |
| `cogmo model list [--model <id>] [--provider <name>]` | Show routing rows with effective limits and source (`db`/`litellm`/`default`). |
| `cogmo model remove <id> [--provider <name>]` | Remove one row or every row for the model. |
| `cogmo model refresh` | Ask `serve` to fetch the model catalog now; refused while `MODEL_CATALOG_URL` is `off`. `cogmo model list` shows when it was fetched, once a route exists ([providers.md](providers.md#limits-resolution)). |
| `cogmo image-provider`, `cogmo image-model` | Add, list and remove image providers and models ([image-generation.md](image-generation.md)). |
| `cogmo subagent` | Add, list and remove sub-agents ([agents.md](agents.md)). |

The `provider` and `model` CLIs share their domain functions with the wizard (`src/agent/provider/add-provider.ts`, `src/agent/provider/add-model-routing.ts`) — the wizard is a thin interactive front-end over the same code path.

### Library

`@clack/prompts`: masked input, spinners, confirm prompts, multi-select, and the `autocomplete` picker the model step uses.

## What the wizard does NOT do

- **Write `.env` or any configuration file.** Settings go to the database. The skills step also creates the skills repo on disk and sets its `origin`.
- **Collect user facts.** Name, timezone, preferences come from the agent-led `ONBOARDING` flow during the first conversation.
- **Replace env for infrastructure.** `DATABASE_URL`, `COGMO_MASTER_KEY`, `TEMPORAL_*`, ports — these stay as env vars. The wizard reads them but doesn't set them.
- **Provide a web UI.** CLI only; the web UI shows settings but can't change them yet (`todo.md`).

## Persistence

| Table | What the wizard writes |
|-|-|
| `secrets` ([infrastructure.md](infrastructure.md)) | Every credential, encrypted; `validated_at` when a check passed |
| `llm_providers`, `model_providers` ([providers.md](providers.md)) | Provider rows (type, base URL, secret) and their model routes |
| `image_providers`, `image_models` ([image-generation.md](image-generation.md)), `voice_config` ([voice.md](voice.md)) | Image providers and models, the voice config |
| `channels`, `user_identities` ([transport/overview.md](transport/overview.md)), `steering_rules` | The Telegram channel with its allowlist and its channel rules |
| `coding_repos` | The skills repo's row |

The wizard starts no adapters: it persists config, and `cogmo serve` reads it at its next start. Voice settings and the image catalog are read live; a replaced image provider key takes a restart.

## Concurrent runs

Migrating and seeding are idempotent and run every time (in non-interactive mode, once the input has been validated), so nothing detects a fresh install. `cogmo seed` and `cogmo setup` migrate and seed the default user, profile and channels; `cogmo serve` migrates, seeds only the fal catalog and the web channel, and refuses to start without a default user and profile; `pnpm db:migrate` migrates. All of them run under one session-level advisory lock (`bootstrapLock`, `src/db/bootstrap-lock.ts`), taken on a reserved connection before any transaction opens, so concurrent runs migrate one at a time and each sees what the previous holder seeded. The lock needs a pool of at least two connections, and refuses a smaller `max` before taking it. A `max` from the URL or `PGMAX` counts as its number, rounded up; one that isn't a number opens no connection, so the lock refuses it too. `cogmo setup` holds it across migrate, `--reset` and the default seed, and again around the wizard's skills-repo init, not across the interactive prompts. The default profile's insert is also keyed on `uq_profiles_user_name`, and the direct and web channels' on `uq_channels_fixed_type`.
