# Deployment

This is the canonical install guide. Cogmo is a single Node.js process distributed as a Docker image; you bring the supporting infrastructure.

## Prerequisites

| Component | Version | Notes |
|-|-|-|
| PostgreSQL | **18** | One instance shared by Cogmo and Hindsight; Temporal's databases can sit on it too. CI tests against PG 18 (`pgvector/pgvector:pg18`). 15 to 17 work for experiments only, once you run [`init-db.sql`](apps/server/scripts/init-db.sql) from the repo on Cogmo's database: it adds a stand-in for PG 18's `uuidv7()` whose ids aren't in order. |
| pgvector | latest | Postgres extension for vector storage. The `pgvector/pgvector:pg18` image bundles it. |
| Temporal | Server 1.33.x | `temporalio/server` on two databases of its own, with a namespace for Cogmo. See [Temporal](#temporal). |
| [Hindsight](https://github.com/hindsightai/hindsight) | 1.4.1 or later 1.4.x, slim recommended; 1.3.3 or later 1.3.x is accepted | Memory server, HTTP API on port 8888. Cogmo reads the server's version at boot and refuses to start outside `cogmo.hindsightCompat` in `apps/server/package.json`, so check the range before upgrading either ([Upgrading Hindsight to 1.4](#upgrading-hindsight-to-14)). See [Hindsight image variant](#hindsight-image-variant) for which tag to pick. |
| S3-compatible object storage | any | A bucket for files and attachments. `serve` checks it at boot. See [Object storage](#object-storage). |
| Docker | latest | For pulling and running the image. |

Cogmo stores its application state in your Postgres; Hindsight stores its vectors in the same Postgres (different schema). One database is enough for personal scale.

### Hindsight image variant

Hindsight publishes two image families: **slim** (`:<version>-slim`, ~0.5 GB to pull, no local ML) and **full** (`:<version>`, ~2 GB to pull, bundles PyTorch + embedding/reranker models). Pin a release inside `cogmo.hindsightCompat`, not a floating `latest`, which moves past the range on Hindsight's next minor and stops Cogmo booting. Hindsight migrates its database when it starts, and a migration can change data, so back the database up before moving to a new version. Cogmo recommends **slim** for most deployments:

- Embeddings and reranking through a hosted provider, with a key you already have for Cogmo's own LLM calls, cost a few cents a month at personal scale. [Hindsight's installation docs](https://hindsight.vectorize.io/developer/installation) list the settings, and [Hindsight reranker](#hindsight-reranker) the ones Cogmo needs.
- It starts in seconds instead of a minute, and idles under 500 MB of RAM.

Pick **full** only if you need fully offline operation (air-gapped deploy, no external API calls for memory) and can spare ~4 GB of always-on RAM.

The API images ship without `curl` or `wget`. A healthcheck that runs inside the container (Docker `HEALTHCHECK`, compose `healthcheck:`) therefore has to use the image's Python:

```bash
python3 -c "import urllib.request; urllib.request.urlopen('http://localhost:8888/health', timeout=5)"
```

A probe from the host or a sidecar can `curl` the published port's `/health` as usual.

### Hindsight reranker

Set the reranker explicitly and end its failover chain with `rrf`. Hindsight defaults to the `local` reranker, which the slim image does not ship, and a reranker that fails takes the whole recall down with it unless the chain ends in `rrf`. A turn whose recall fails goes on without memories, so a broken reranker raises no error: the agent just stops remembering things. `/health` warns within a few minutes ([Memory checks](#memory-checks)), and `cogmo.memory.recall.failures` counts the turns affected ([Observability](#observability)).

```bash
# Primary: a hosted cross-encoder. Set its key explicitly — it otherwise falls back
# to HINDSIGHT_API_LLM_API_KEY, and a key for any other provider 401s on every rerank.
HINDSIGHT_API_RERANKER_PROVIDER=openrouter
HINDSIGHT_API_RERANKER_OPENROUTER_API_KEY=...
HINDSIGHT_API_RERANKER_OPENROUTER_MODEL=voyageai/rerank-2.5
# The default is 60s, and a recalling turn waits on it.
HINDSIGHT_API_RERANKER_OPENROUTER_TIMEOUT=2
# The default is 3 retries within a 10s budget before the chain moves on.
HINDSIGHT_API_RERANKER_MAX_RETRIES=0

# Failover: keep the fusion order instead of failing the recall.
HINDSIGHT_API_RERANKER_1_PROVIDER=rrf
```

- **Indexed members inherit nothing.** `HINDSIGHT_API_RERANKER_1_*` reads nothing from the primary's settings or the shared provider keys, so give each member every setting it needs under its own index. `rrf` needs none.
- **A dead primary costs time once per 30 seconds.** Hindsight sets a failed member aside for 30s, trying the healthy members first, then probes it again on the next request. So each window's first recall, and any that start before it fails, spends the primary's full timeout before `rrf` answers. That is why the timeout is short and retries are off.
- **A quiet counter is not proof of health.** It only sees turns that recall, and the default `heuristic` mode skips greetings, acks and continuations while an `off` profile never recalls at all.
- **A failover is not a failure.** When `rrf` answers, the recall succeeds and `cogmo.memory.recall.failures` stays at zero, even though ranking quality has dropped. Hindsight logs a `WARNING` each time a member fails, about once per 30s while the primary stays down, so watch its logs to catch it.
- **Skipping the cross-encoder is valid.** `HINDSIGHT_API_RERANKER_PROVIDER=rrf` on its own is free and has no dependency that can go down, at a cost of a few percent of ranking quality. For model choice and costs, see [design/memory.md → Reranking](design/memory.md#reranking).

## The image

Each release publishes to GitHub Container Registry:

```text
ghcr.io/iskhakovt/cogmo:<version>
ghcr.io/iskhakovt/cogmo-skills:<version>    # container-tier skills run in it
ghcr.io/iskhakovt/cogmo-devbase:<version>   # coding tasks run in it
```

You run `cogmo`; it pulls the other two at its own version when it first needs them. All three are published for `linux/amd64` and `linux/arm64`, and Docker picks the host's.

See [packages](https://github.com/iskhakovt/cogmo/pkgs/container/cogmo) for available tags. Versions are SemVer, computed by [semantic-release](https://semantic-release.gitbook.io/) from Conventional Commit titles when a release is dispatched from `main` (see [CONTRIBUTING.md → Release process](CONTRIBUTING.md#release-process)). Pin a tag in production — don't track `latest`.

To build locally instead:

```bash
docker buildx bake --load --set cogmo-e2e.tags=cogmo cogmo-e2e                     # version = "dev"
VERSION=0.0.0-dev docker buildx bake --load --set cogmo-e2e.tags=cogmo cogmo-e2e   # override the embedded version string
```

The image is based on `node:26-trixie-slim` (Debian 13), runs as the `node` user (UID 1000), and exposes port 9090 (web UI and health). Default entrypoint: `node --import ./dist/otel.js dist/main.js serve`. The `--import` hook initializes OpenTelemetry if configured (see [Observability](#observability)) and is a no-op otherwise.

## Persistent state

Cogmo writes runtime state under `/var/lib/cogmo` inside the container:

| Path | Contents |
|-|-|
| `/var/lib/cogmo/skills` | Bare git repository for the skill library. Authoritative — losing it means losing every registered skill. |
| `/var/lib/cogmo/repos` | Git clones of the repos registered with `/repo add`, which coding tasks branch from. Keep it: Cogmo doesn't clone a lost one again. |
| `/var/lib/cogmo/worktrees` | One clone per coding task. Holds the unpushed work of tasks still running, and of failed or cancelled ones whose work couldn't be pushed. |
| `/var/lib/cogmo/askpass` | Short-lived credential helpers for git over HTTPS. Regenerable. |
| `/var/lib/cogmo/sockets` | Per-task Docker API proxy sockets. Regenerable. |

The image pre-creates all five with `node:node` ownership. If you don't bind-mount, state lives inside the container's writable layer and is lost when the container is removed — fine for kicking the tires, **never for production**: the skills repo is irreplaceable.

### Bind-mount permissions

When you bind-mount a host directory over `/var/lib/cogmo`, the host directory's ownership shadows the in-image chown. The container process runs as **UID 1000**, so the directory must be owned by the host UID that container UID 1000 maps to (or be world-writable, which you don't want).

On a rootful daemon without `userns-remap`, container UIDs are host UIDs:

```bash
# Once, before first start, on the host:
sudo install -d -o 1000 -g 1000 /var/lib/cogmo
```

On a rootless daemon, container UIDs map into the daemon user's subordinate range (`/etc/subuid`): container root is the daemon's user, and UID 1000 is the range's start plus 999. Create the directory as the daemon's user and chown it from inside the daemon's user namespace:

```bash
# Once, before first start, as the daemon's user:
sudo install -d -o "$(id -u)" -g "$(id -g)" /var/lib/cogmo
docker run --rm -v /var/lib/cogmo:/d busybox chown 1000:1000 /d
```

To run under another UID and GID, put them in place of `1000` in your setup above and pass `--user <uid>:<gid>` to `docker run`. A coding task works in clones the app creates, so its image's user must match the app's: `cogmo-devbase` runs as UID 1000, and a repo's devcontainer image may differ (`todo.md` tracks the in-container git ownership guard). The Docker socket Cogmo mounts in a coding task needs the same match: on a rootless daemon a task whose uid is the app's can connect to it, and any other gets `EACCES`.

Elsewhere:

- **Podman:** the `:U` mount flag (`-v /var/lib/cogmo:/var/lib/cogmo:U`) chowns the host directory and everything in it at every start, in place of the setup above.
- **Kubernetes hostPath:** `securityContext.fsGroup` does not apply to it. Chown the host path first, or in an `initContainer` with `runAsUser: 0` and `CAP_CHOWN`.
- **NixOS:** a `systemd.tmpfiles.rules` entry such as `"d /var/lib/cogmo 0750 1000 1000 -"`.

## Configuration

All configuration is via environment variables. The schema is in [`apps/server/src/env.ts`](apps/server/src/env.ts).

LLM provider keys, Telegram bot tokens and similar credentials are **not** env vars: `cogmo setup` stores them encrypted in the DB. `TAVILY_API_KEY`, `OPENROUTER_API_KEY` and `FAL_API_KEY` are read as fallbacks when the DB has no key (`FAL_API_KEY` is copied into the DB at boot); prefer `cogmo setup`. Don't put secrets in env files. Keep `COGMO_MASTER_KEY`, `DATABASE_URL` and `HINDSIGHT_API_KEY` in host secret management ([sops-nix](https://github.com/Mic92/sops-nix), [Vault](https://www.vaultproject.io/), systemd `LoadCredential`, Docker secrets); each accepts a `_FILE` variant.

### Required

| Variable | Purpose |
|-|-|
| `DATABASE_URL` | Postgres connection string (e.g. `postgresql://cogmo:pw@host/cogmo`). Also accepts `DATABASE_URL_FILE` for Docker secrets, except in `cogmo seed`, which reads `DATABASE_URL` alone. |
| `COGMO_MASTER_KEY` | 32-byte base64 master key. Encrypts every credential at rest (AES-256-GCM, HKDF-derived per purpose). Generate with `cogmo gen-key`. Also accepts `COGMO_MASTER_KEY_FILE` for Docker secrets. **Losing it means re-entering every credential.** |
| `HINDSIGHT_URL` | Hindsight server URL (e.g. `http://hindsight.internal:8888`). |
| `HINDSIGHT_API_KEY` | Bearer token for the Hindsight API; must equal the server's `HINDSIGHT_API_TENANT_API_KEY`. Boot refuses a Hindsight that answers without it — see [Securing internal services](#securing-internal-services). Also accepts `HINDSIGHT_API_KEY_FILE`. |
| `TEMPORAL_ADDRESS` | Temporal frontend's gRPC address as `host:port`, with no scheme (e.g. `temporal:7233`). |

### Optional

The defaults suit the image: every host-state path sits under `/var/lib/cogmo/`, which it creates with the right owner. Override a path only when your mounts demand it. With `SANDBOX_RUNTIME` set, boot names whichever of `SANDBOX_PROXY_SOCKET_DIR` and `SANDBOX_ASKPASS_DIR` it can't write to. The repos and worktrees directories aren't checked: a wrong owner there shows at the first `/repo add` or coding task.

#### Temporal connection

| Variable | Default | Purpose |
|-|-|-|
| `TEMPORAL_NAMESPACE` | `cogmo` | The namespace Cogmo's workflows run in. `serve` refuses to start when the server doesn't have it. Each deployment needs a namespace of its own: workflow ids are namespace-wide, and boot deletes every Cogmo cron Schedule in the namespace that it doesn't declare. |
| `TEMPORAL_TLS` | — | `true` / `1` connects to the frontend over TLS; unset, `false` or `0` connects in plaintext. The `TEMPORAL_TLS_*` variables below are refused while it is off. See [Temporal](#temporal) → TLS. |
| `TEMPORAL_TLS_CA_FILE` | — | PEM CA certificates to trust for the server's certificate. Unset, the system's roots. |
| `TEMPORAL_TLS_CERT_FILE` | — | PEM client certificate for mutual TLS. Set together with `TEMPORAL_TLS_KEY_FILE`. |
| `TEMPORAL_TLS_KEY_FILE` | — | PEM private key of the client certificate, unencrypted. Given as a file only. |
| `TEMPORAL_TLS_SERVER_NAME` | — | The name to verify the server's certificate against, when the host in `TEMPORAL_ADDRESS` isn't on it. |

#### Logging & locale

| Variable | Default | Purpose |
|-|-|-|
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace`. `trace` adds each SQL statement with its parameter count, not the values. |
| `USER_TIMEZONE` | `UTC` | Used for `get_current_time` and scheduling. An IANA name such as `Europe/London`; the server refuses to start with one it doesn't know. |

#### Model catalog

| Variable | Default | Purpose |
|-|-|-|
| `MODEL_CATALOG_URL` | LiteLLM's `model_prices_and_context_window.json` on `raw.githubusercontent.com` | Where the six-hourly refresh fetches each model's context window and output limit (an http(s) URL), so a model released since the last cogmo release gets real limits. `off` disables the refresh; limits then come from the snapshot bundled with the release. Needs egress to the URL's host; a URL with embedded credentials is refused. |
| `MODEL_CATALOG_OPENROUTER_URL` | OpenRouter's `https://openrouter.ai/api/v1/models` | Where the same refresh fetches the limits of `openrouter/*` model ids, which LiteLLM's registry lacks. `off` refreshes LiteLLM's registry alone and leaves those ids to its keys and the bundled snapshot. When the list can't be fetched or is unusable, the previous refresh's entries for those ids stay. Same URL rules as `MODEL_CATALOG_URL`; unread while that is `off`. |

#### Memory (Hindsight)

| Variable | Default | Purpose |
|-|-|-|
| `HINDSIGHT_RECALL_MAX_QUERY_TOKENS` | `500` | Truncation budget for recall queries, in `o200k_base` tokens. Must match Hindsight's `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS`, and Hindsight's `HINDSIGHT_API_TOKENIZER_ENCODING` must stay at its `o200k_base` default: the server cuts an over-cap query itself and logs a warning. Raise both for longer context in the recall query; past about 1500 tokens the search itself gets worse. |

#### Object storage

Required by `serve`, which checks the bucket at boot. With `S3_ENDPOINT` unset the client targets AWS S3, and with no key pair set it uses ambient AWS credentials.

| Variable | Default | Purpose |
|-|-|-|
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` | — / `cogmo-files` / — / — / `us-east-1` | Object storage for the file tools and image attachments. Any S3-compatible store works; dev and tests run RustFS. |
| `S3_CLIENT_ENCRYPT` | — | `true` / `1` enables client-side AES-256-GCM for **both** attachments and workspace files. The bucket sees only ciphertext bodies, stored as `application/octet-stream`. An object without the encryption prefix is read as plaintext, so the flag is safe to turn on for a populated bucket; turned *off* again, it leaves the encrypted objects unreadable. **Object keys stay plaintext**, file names included. Rotating `COGMO_MASTER_KEY` requires re-encrypting every encrypted object. Off by default. |

#### Session & debounce

| Variable | Default | Purpose |
|-|-|-|
| `SESSION_IDLE_TIMEOUT_MINUTES` | `60` | Channel-session idle timeout, from the later of the last message and the chat's `/resume`. The next inbound message after this gap starts a fresh conversation. A web chat never idles out while its stream is open. |
| `DEBOUNCE_IDLE_SECONDS` | `3` | Quiet window after the last inbound message before the orchestrator fires; fractions of a second are honoured. Tunes responsiveness vs. batching. `0` with no cap fires right after each message. |
| `DEBOUNCE_MAXWAIT_SECONDS` | `30` | Hard cap on debounce wait, from the burst's first message — even in a streaming burst the orchestrator fires by this deadline. `0` sets no cap; with `DEBOUNCE_IDLE_SECONDS=0`, the cap alone decides. |
| `TURN_BUSY_POLICY` | `queue` | What happens to messages sent while a turn runs. `queue`: they wait and are answered by the next turn, started as soon as the running one settles. `interrupt`: a new user message stops the running turn at its next safe point, and the next turn answers it. The stopped reply is left unfinished; it keeps its finished steps and the text of the call it stopped, but text a worker streamed and died before recording stays on screen without reaching the transcript, and a reply a worker recorded and died before delivering stays in the transcript without being delivered. See [`design/turn-batching.md`](design/turn-batching.md#busy-policy). |
| `DEBOUNCE_RESUME_POLICY` | — | Refused at boot when set: `debounce` and `flush` need nothing (unset it), `await_input` is not supported. `TURN_BUSY_POLICY` replaces it. |
| `BOUNDARY_PROMPT_TIMEOUT_SECONDS` | `30` | How long the "Resume previous / Start fresh" prompt waits for an answer after a session goes idle before starting fresh. |
| `BOUNDARY_PROMPT_MIN_USER_TURNS` | `3` | User turns the previous conversation needs before that prompt is shown at all. |
| `DIRECT_REPLY_RETENTION_DAYS` | `7` | How long a Direct client's reply feed keeps an entry, and a voice reply its clip in object storage, before the daily `direct-reply-sweep` deletes them. A client that reads less often loses the bytes of what it missed. |

#### Web UI server

| Variable | Default | Purpose |
|-|-|-|
| `WEB_HOST` | `0.0.0.0` | Bind host for the web UI and health server. Keep the container default and restrict at the publish layer (see [Web UI](#web-ui)); set `127.0.0.1` on a bare-metal run with no proxy. |
| `WEB_PORT` | `9090` | Port for the web UI and `/health`. |
| `WEB_SESSION_TTL_DAYS` | `30` | Absolute lifetime of a web UI login session. |
| `WEB_STATIC_ROOT` | `./apps/web/dist` | Built SPA directory. The image ships it at the default. |
| `WEB_INSECURE_COOKIES`, `WEB_DEV_ALLOW_ORIGIN` | — | Local dev only: drop the `__Host-`/`Secure` cookie hardening and allow a cross-origin SPA. Leave unset in production. |

#### Connector server

| Variable | Default | Purpose |
|-|-|-|
| `CONNECTOR_PORT` | — | Port for the connector server (gRPC over h2c). Unset, none starts. See [Connectors](#connectors). |
| `CONNECTOR_HOST` | `0.0.0.0` | Bind host for the connector server. Restrict at the publish layer, as for `WEB_HOST`; set `127.0.0.1` on a bare-metal run with no proxy. |
| `CONNECTOR_LEASE_SECONDS` | `120` | How long a connector job waits to be accepted, and once accepted for its connector to reconnect, before it fails. |

#### Sandbox backend

| Variable | Default | Purpose |
|-|-|-|
| `SANDBOX_BACKEND` | `local-docker` | `local-docker`, the only backend, also when unset or empty. Any other value, `daytona` included, is refused before a database connection, by `serve`, `seed` and every command that loads the environment ([Upgrading from Daytona](#upgrading-from-daytona)). |
| `SANDBOX_RUNTIME` | — | OCI runtime for sandbox containers: `runc`, on a rootless Docker daemon ([design/sandbox.md → Runtime](design/sandbox.md#runtime-confirmed)). When unset the sandbox module doesn't initialize and coding-delegation features fail with a clear error on first use; any other non-empty value fails env parse. |
| `SANDBOX_PROXY_SOCKET_DIR` | `/var/lib/cogmo/sockets` | Host directory for per-task Docker proxy sockets. Each task container gets `<dir>/<taskId>-<generation>.sock` bind-mounted at `/var/run/docker.sock`, the generation a counter the Cogmo process keeps, so child-container creation flows through the proxy (label injection, runtime override, deny rules). Its `egress/` directory holds the egress sockets of skills sessions, and `egress-ca/` the certificates they trust, so with `COGMO_SKILLS_EGRESS_DIR` set its path may be at most 44 bytes long, or the boot fails. Created at boot if missing. |
| `SANDBOX_HOST_DOCKER_SOCKET` | `/var/run/docker.sock` | Host Docker socket the proxy forwards to. Override when the rootless daemon's socket is mounted elsewhere. It must reach the same daemon as `DOCKER_HOST`: Cogmo compares their ids at start and refuses two different ones. |
| `SANDBOX_ALLOW_ROOTFUL_DAEMON` | — | `true` / `1` lets the Local-Docker sandbox start on a Docker daemon running as root, with a warning. Unset, it refuses one, whether it is the daemon task containers run on (`DOCKER_HOST`) or the one `SANDBOX_HOST_DOCKER_SOCKET` reaches: a container that escapes such a daemon reaches host root ([design/sandbox.md → Runtime](design/sandbox.md#runtime-confirmed)). A daemon whose `/info` can't be read stops boot either way, after at most 60 seconds. |
| `SANDBOX_ASKPASS_DIR` | `/var/lib/cogmo/askpass` | Host root for per-task git-askpass material (PAT, SSH signing key, helper script). Bind-mounted at `/tmp/cogmo-askpass` per task; wiped on task stop. |

Cogmo starts sandbox containers beside its own, so its container needs three things more than the [bootstrap commands](#bootstrap-sequence) give it: the daemon's socket mounted (at `/var/run/docker.sock`, or wherever `DOCKER_HOST` and `SANDBOX_HOST_DOCKER_SOCKET` say); a user that may open it; and `/var/lib/cogmo` mounted from the same path on the host, since the daemon resolves the paths Cogmo hands it on the host.

#### Coding delegation

See [`design/coding-delegation.md`](design/coding-delegation.md) for the full lifecycle.

| Variable | Default | Purpose |
|-|-|-|
| `COGMO_REPOS_DIR` | `/var/lib/cogmo/repos` | Host root for git clones registered via `/repo add`. Bind-mount this for persistence. |
| `COGMO_WORKTREES_DIR` | `/var/lib/cogmo/worktrees` | Host root for per-task git clones. |
| `COGMO_DEVBASE_IMAGE` | `ghcr.io/iskhakovt/cogmo-devbase:<VERSION>` | Image for task containers, unless the repo's database row names one. A repo added with `/repo add` names none, whatever its `.devcontainer/` says. Defaults to the matched-version image inside the cogmo container, or `:latest` outside. Override at deploy time to pin or roll back. |
| `CODING_CLAUDE_MODEL` | `opus` | Claude Code model for coding tasks: an alias or a full model id. A `model` in the target repo's `.claude/settings.json` wins over it. Set `sonnet` for an account without Opus, or to use up a Claude plan more slowly. For Haiku, use the full id: the CLI ignores the alias as a default. |
| `CODING_TASK_IDLE_TTL_MINUTES` | `20` | How long a task container is kept beyond the longest its work may take, counted from its creation. |

Each task pushes a branch of its own, `cogmo/<task-id>`. The tasks of [skill drafts](#skill-drafts) push `draft/<task-id>` to the skills repo's remote. If a remote's rules limit which branches Cogmo's identity can create and push, allow `cogmo/*`, and on the skills repo's remote `draft/*` too.

#### Skills runtime

See [`design/skills.md`](design/skills.md) for two-tier (Pyodide + container) execution and warm-pool sizing.

| Variable | Default | Purpose |
|-|-|-|
| `COGMO_SKILLS_PATH` | `/var/lib/cogmo/skills` | Host path of the bare git repo backing the skill library. **Authoritative — losing it means losing every registered skill.** Bind-mount this for persistence. |
| `COGMO_SKILLS_IMAGE` | `ghcr.io/iskhakovt/cogmo-skills:<VERSION>` | Base image for container-tier skill workers. Same matched-version semantics as `COGMO_DEVBASE_IMAGE`. Don't pin it below the cogmo release: the host runs modules from the image's `cogmo_skills_runtime`. Container-tier worker creation refuses an image speaking an older supervisor protocol, and the deps reaper fails against one without `cogmo_skills_runtime.abi`. A custom image needs `setpriv` (util-linux) and the user `cogmo` as uid 1000. |
| `COGMO_SKILLS_POOL_MIN` | `0` | Always-warm container-tier worker count. With the default `0` the pool is lazy-constructed on first container-tier invocation and drops back to zero idle workers after `COGMO_SKILLS_POOL_IDLE_SHUTDOWN_MS`. First invoke per idle period pays a cold start (~1-2 s). Set `1` for steady-state ~300 ms interactive latency at the cost of one always-running worker. |
| `COGMO_SKILLS_POOL_IDLE_SHUTDOWN_MS` | `1800000` (30 min) | Idle threshold before warm container-tier workers above `COGMO_SKILLS_POOL_MIN` are torn down. Sweep cadence is fixed at 60 s. |
| `COGMO_SKILLS_EGRESS_DIR` | — | Directory of the skills egress proxy's Unix socket, such as `/var/lib/cogmo/egress`; `cogmo serve` runs the proxy when it is set, in a child process of its own that takes about 140 MB at rest, and more with each response in flight: about 310 MB with 16 large ones at a time and 460 MB with 48. An absolute path of at most 83 bytes, to a directory of this deployment's own, under a parent no other user can write. Cogmo creates it with mode `0700`; one that exists must be owned by Cogmo's user with that mode and not be a link, or the boot fails. Set the same value for any `cogmo skills` command run beside `serve`, as the same user; one in another container needs the directory mounted. What it changes is [below](#skills-egress-proxy). |
| `COGMO_SKILLS_DEPS_VOLUME` | `cogmo-skills-venvs` | Named Docker volume holding container-tier skills' dependency environments, one per lockfile. Cogmo creates it, with a label saying every session that runs skill code mounts it read-only; only the short sessions that install dependencies, and the daily cleanup, write it. An environment serves one Python version and one architecture: after a move between amd64 and arm64, each skill installs again at its first run, from the same lockfile. Naming a volume that already exists without that label works, with a warning at boot, since what is on it may have been written by a skill. The default suits one Cogmo per Docker host. **Several on one host must override it** (`...-staging` / `...-prod`): sharing one, each removes environments only the other uses. See `design/skills-runtime.md` → Populate. |

##### Skills egress proxy

With `COGMO_SKILLS_EGRESS_DIR` set, a skill reaches only the hosts its manifest declares, through the proxy ([`design/skills-egress.md` → Egress proxy](design/skills-egress.md#egress-proxy)):

| | Proxy on | Proxy down | `COGMO_SKILLS_EGRESS_DIR` unset |
|-|-|-|-|
| `ctx.http` | Ports 80 and 443 of an allowed host, unless the `network.allow` entry names another (`host:port`). The proxy connects to the address it checked, serves a run only while it is in flight, and records every request. | Requests fail. | Sent by Cogmo itself. |
| Container-tier skills | No network of their own. Their HTTP clients reach the same hosts, at up to 64 MiB a response, through the proxy and certificate variables in their environment. A client that reads neither, a host the skill doesn't declare and any protocol but HTTP fail. Dependencies install from PyPI through it. | One with a `network:` block or dependencies to install doesn't start; its run ends `egress_unavailable`. | The container's network. |
| Registering and checking a skill, in a sandbox | Dependencies resolve and install through it. The skill's import and tests get a recorded placeholder answer from the hosts it declares and nothing from any other. Use this release's skills image. | Refused with `registrar_unavailable: index`, as before the first start has made the certificate; a retry proceeds. | Dependencies install over the container's network. The skill's import and tests have none. |
| Approving a skill | Its dependencies are resolved again through it. | Refused the same way, unless the skill has no dependencies. | Its dependencies are resolved over the container's network. |
| A secret bound to a place in a request (`secrets[].binding`, `substitute: "header:…"` included) | Reaches the skill as a placeholder; the proxy writes the value in at the bound destination alone. One the skill uses in any other way stops working until its binding says so or is removed. | | The skill holds the value. |

Without a sandbox, registering skips the dependency install, the CPython checks, a container-tier skill's import and the tests, and approving doesn't resolve the dependencies again, so neither needs the proxy. A wasm-tier skill is still imported with its packages, in a child process of Cogmo's, to read its schemas. Cogmo itself downloads a wasm-tier skill's packages, not through the proxy.

`cogmo skills egress-check` lists what in the enabled container-tier skills would not work with the egress proxy as their only way out: no `network:` block, hosts it does not list, private addresses, and clients that cannot use the proxy. Setting `COGMO_SKILLS_EGRESS_DIR` puts that restriction in force; without it, container-tier skills reach the network directly. So run the command before you set it, and fix what it lists. It reads the deployed code without running it and changes nothing, so it misses hosts built at run time and what a dependency does. It takes the same environment as `serve` but connects only to the database, which must already be on this release's schema, and reads the repo at `COGMO_SKILLS_PATH`.

The proxy's request log, `skill_egress`, keeps each request's host and path, never its query, headers or body. A daily clean-up at 03:17 UTC deletes requests older than 30 days, with the proxy on or off; one a crash cut off goes after the next start with the proxy on. A database backup keeps the rows it was made with, so older requests stay in it for as long as you keep the backup.

#### Skill drafts

The owner asks for a new skill in a private Telegram chat, approves its plan on a card, and approves the finished skill on another ([design](design/skill-drafts.md)). Each attempt at writing it is one coding task on the `skills` repo, so a draft needs what a coding task there does: the [sandbox](#sandbox-backend), Claude credentials, and a remote for the skills repo where Cogmo can open pull requests. `/skills` lists the open drafts, and `/skills abandon <name>` ends one.

#### MCP

| Variable | Default | Purpose |
|-|-|-|
| `MCP_TOOL_BUDGET` | `25` | Maximum MCP tools surfaced to the LLM per turn after profile-glob filtering. Cap exists because LLM tool-selection accuracy degrades past ~30 tools and each tool definition costs ~250-400 prompt tokens. Native and skill tools don't count against this budget. |
| `MCP_CALL_TIMEOUT_MS` | `30000` | Per-call timeout for MCP tool dispatch. |
| `MCP_IDLE_EVICTION_MS` | `600000` (10 min) | A conversation's MCP session unused this long is closed, and what the server kept in it (a browser's tabs and logins) is gone. To turn this off, set a very large value, e.g. `31536000000` (a year); the limit below still applies. |
| `MCP_MAX_SESSIONS_PER_SERVER` | `10` | Most sessions open with one MCP server. Each conversation has its own, which for a stdio server is a process. A new one past the limit closes the least recently used that no call is using, and fails if each is held by a call or still connecting. |

Two conversations can use a server at once, so one that locks something on disk needs its option for running several sessions. Run Playwright MCP with `--isolated`: without it, a second conversation gets `Browser is already in use`.

Two reasons to lower `MCP_MAX_SESSIONS_PER_SERVER`, which applies to every server:

- **A stdio server that can run only once**, because it takes a fixed port or a lock at launch, fails to start for a second conversation. Two failed connects in a row mark it unhealthy, and then no conversation can open a session with it until `/mcp approve`. A limit of `1` avoids most of that by making conversations take turns: a call from another conversation closes the open session, state included, and fails if that session is in use or still connecting. A session closed for being idle, or by `/mcp approve` finishing, can still overlap the next one for a moment.
- **A heavy stdio server** keeps a process for each conversation until its session has gone unused for `MCP_IDLE_EVICTION_MS` or the limit closes it to make room.

## Securing internal services

Hindsight and Temporal answer anything that can reach them unless they are keyed. For Hindsight that means reading and writing every memory bank. For Temporal it means starting, signalling or cancelling any of Cogmo's background work. A private network is not enough on its own, because skills make HTTP requests from inside Cogmo's process and so share its network position.

`cogmo serve` probes Hindsight at boot and refuses to start if it answers an unauthenticated request or rejects Cogmo's key. Temporal's credential is a TLS client certificate, which mutual TLS checks in the handshake: see [Temporal](#temporal).

A dependency that can't be reached or answers inconclusively (a 404 from a wrong base path, a 502 from a restarting proxy) is retried for up to 60 seconds, then boot fails. The Hindsight version, S3 bucket and Temporal namespace checks behave the same way. The checks run concurrently, so a dependency that stays down shows up within about a minute as a restart loop with the reason logged.

`cogmo temporal rebuild` runs the Temporal check too, and `cogmo model refresh`, `cogmo turn resume` and `cogmo turn abandon` that check before they send anything; other one-shot commands skip them. Every command that loads the runtime env refuses a `HINDSIGHT_URL` containing `user:password@`, and `serve` and each command that works on the database, `setup`, `seed` and `skills egress-check` aside, a half-set `S3_ACCESS_KEY` / `S3_SECRET_KEY` pair.

### Hindsight

Start the server with the built-in API-key tenant extension, using the same value as Cogmo's `HINDSIGHT_API_KEY`:

```bash
HINDSIGHT_API_TENANT_EXTENSION=hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension
HINDSIGHT_API_TENANT_API_KEY=<same value as HINDSIGHT_API_KEY>
```

The key does not cover everything:
- **Open routes:** `/health`, `/version`, `/metrics`, `/docs`, `/redoc` and `/openapi.json` answer without it (verified on 1.4.1).
- **MCP endpoint:** uses the same key unless `HINDSIGHT_API_TENANT_MCP_AUTH_DISABLED` is set.
- **Control Plane UI:** a separate app with its own `HINDSIGHT_CP_ACCESS_KEY`. Cogmo does not use it — use the API-only image.

Knowledge banks and sessions are on by default and behind the same key. Cogmo uses neither, so turn both off; their HTTP routes (`/v1/default/knowledge-banks…` and `/v1/default/banks/<bank>/sessions…`) then answer 404:

```bash
HINDSIGHT_API_ENABLE_KB=false
HINDSIGHT_API_ENABLE_SESSIONS=false   # new in 1.3.3
```

### Temporal

Cogmo's background work and every turn run on Temporal ([`design/orchestration-temporal.md`](design/orchestration-temporal.md)). Run the server image, `temporalio/server`, with every service role in one container. The `temporalio/auto-setup` image is deprecated; `temporalio/admin-tools` creates the schema and the namespace instead. Pin both images to the same server version, e.g. `1.33.0`.

**Network.** The commands in this guide reach each container by name, which Docker resolves only on a network you create: `docker network create cogmo`. Attach the containers of Postgres and Hindsight to it as `postgres` and `hindsight`, or put their addresses in place of those names.

**Databases.** Temporal keeps its state in two databases, `temporal` and `temporal_visibility`, which can sit on the Postgres Cogmo uses. Give them a role of their own, then create and migrate both from `admin-tools`:

```bash
docker run --rm --network cogmo -e PGPASSWORD=<password> --entrypoint sh temporalio/admin-tools:1.33.0 -c '
  set -eu
  tool() { temporal-sql-tool --plugin postgres12 --ep postgres -p 5432 -u temporal --pw "$PGPASSWORD" "$@"; }
  tool --db temporal create
  tool --db temporal setup-schema -v 0.0
  tool --db temporal update-schema -d /etc/temporal/schema/postgresql/v12/temporal/versioned
  tool --db temporal_visibility create
  tool --db temporal_visibility setup-schema -v 0.0
  tool --db temporal_visibility update-schema -d /etc/temporal/schema/postgresql/v12/visibility/versioned'
```

Before upgrading the server, stop it and run the two `update-schema` lines with the new version's `admin-tools`. Server 1.33 refuses to start on the visibility schema 1.32 leaves.

Don't back these databases up, and never restore them from a dump: cogmo rebuilds what they hold from its own database ([Losing Temporal's databases](#losing-temporals-databases)), and an old copy resumes work cogmo has already finished. Back up cogmo's database and the skills repo (`COGMO_SKILLS_PATH`) together.

**Server.** It reads its configuration from the environment, and refuses to start without a dynamic config file, at `/etc/temporal/config/dynamicconfig/docker.yaml` unless `DYNAMIC_CONFIG_FILE_PATH` says otherwise. An empty file is enough; this one keeps workflow ids to the length the Postgres schema holds:

```yaml
# dynamicconfig/docker.yaml
limit.maxIDLength:
  - value: 255
    constraints: {}
```

```bash
docker run -d --name temporal --network cogmo \
  --restart=unless-stopped \
  -e DB=postgres12 \
  -e DB_PORT=5432 \
  -e POSTGRES_SEEDS=postgres \
  -e POSTGRES_USER=temporal \
  -e POSTGRES_PWD=<password> \
  -e BIND_ON_IP=0.0.0.0 \
  -v ./dynamicconfig:/etc/temporal/config/dynamicconfig:ro \
  temporalio/server:1.33.0
```

Leave `system.numConsecutiveWorkflowTaskProblemsToTriggerSearchAttribute` at its default of 5: at 0 the server doesn't report stalled workflows, and the health check warns `unsupported`.

`BIND_ON_IP=0.0.0.0` makes the frontend listen beyond the container's loopback; publish no port, since Cogmo reaches it over the shared network.

**Namespace.** Create Cogmo's once the server answers, one per deployment: a second deployment in the same namespace shares its workflow ids, and each boot deletes the other's cron Schedules.

```bash
docker run --rm --network cogmo temporalio/admin-tools:1.33.0 \
  temporal operator namespace create --address temporal:7233 --namespace cogmo --retention 720h
```

Retention is how long the server keeps a closed workflow, and so how long it refuses a second run of the same event: keep it no shorter than the longest an event may be sent again. `serve` refuses to start when the namespace is missing, and names the command above. With TLS on, mount the certificates into that container (`-v ./temporal-tls:/certs:ro`) and add `--tls-ca-path`, `--tls-server-name` when the address isn't on the server's certificate, and, when the server requires a client certificate, `--tls-cert-path` and `--tls-key-path`.

**TLS.** Mutual TLS is the recommended setup. Without it the frontend (gRPC, port 7233) authenticates nothing: anything that reaches it can start, signal and terminate Cogmo's workflows and read their histories, and that includes requests skills make from inside Cogmo's process. With it, the frontend admits only a holder of a certificate from its client CA.

Create a CA used for this Temporal and nothing else. It signs the server's certificate, whose SAN carries the name Cogmo connects to (e.g. `DNS:temporal`) and which serves as the internode client certificate too, so give it no extended key usage or both `serverAuth` and `clientAuth`; and Cogmo's client certificate. Mount them into the server, and add to its `docker run`:

```bash
  -v ./temporal-tls:/certs:ro \
  -e TEMPORAL_TLS_SERVER_CERT=/certs/server.pem -e TEMPORAL_TLS_SERVER_KEY=/certs/server.key \
  -e TEMPORAL_TLS_SERVER_CA_CERT=/certs/ca.pem \
  -e TEMPORAL_TLS_FRONTEND_CERT=/certs/server.pem -e TEMPORAL_TLS_FRONTEND_KEY=/certs/server.key \
  -e TEMPORAL_TLS_REQUIRE_CLIENT_AUTH=true \
  -e TEMPORAL_TLS_CLIENT1_CA_CERT=/certs/ca.pem -e TEMPORAL_TLS_CLIENT2_CA_CERT=/certs/ca.pem \
  -e TEMPORAL_TLS_FRONTEND_SERVER_NAME=temporal -e TEMPORAL_TLS_INTERNODE_SERVER_NAME=temporal \
```

The server's roles reach each other by IP, so the two `SERVER_NAME` variables name the SAN they verify. Give Cogmo the CA, its certificate and its key as files, Docker secrets for instance:

```bash
  -e TEMPORAL_TLS=true \
  -e TEMPORAL_TLS_CA_FILE=/run/secrets/temporal-ca.pem \
  -e TEMPORAL_TLS_CERT_FILE=/run/secrets/temporal-client.pem \
  -e TEMPORAL_TLS_KEY_FILE=/run/secrets/temporal-client.key \
```

Set `TEMPORAL_TLS_SERVER_NAME` too when the host in `TEMPORAL_ADDRESS` isn't on the server's certificate. `serve` refuses to start, without retrying, on a file it can't read, a certificate without its key, and a handshake either side rejects: a certificate the other side's CA didn't sign, a server name the certificate doesn't carry, a plaintext frontend. A plaintext Cogmo meeting a TLS frontend sees only dropped connections, retried until the 60-second deadline. The server has no authorizer in this setup, so any certificate the CA signs reaches every namespace: keep the CA to these two certificates.

TLS without a client certificate, or none at all, is allowed. Then keep the frontend reachable only from Cogmo. The web UI, `temporalio/ui`, authenticates nobody either unless its OAuth sign-in is on (`TEMPORAL_AUTH_ENABLED`); Cogmo doesn't need it, and if you run it without that, keep it on the private network or behind an authenticating proxy.

### Postgres

Cogmo doesn't check how Postgres authenticates, so key it yourself: use password authentication for Cogmo's `DATABASE_URL`, Hindsight's `HINDSIGHT_API_DATABASE_URL` and Temporal's `POSTGRES_PWD`. Never use `trust` outside local development.

## Bootstrap sequence

Set up Temporal's databases, server and namespace first ([Temporal](#temporal)): `setup` and `serve` both need `TEMPORAL_ADDRESS`, and `serve` checks the namespace.

1. **Generate a master key** (once, on a trusted machine):

   ```bash
   docker run --rm ghcr.io/iskhakovt/cogmo:<version> gen-key
   # → COGMO_MASTER_KEY=...
   ```

   Store it in your secret manager. Set `COGMO_MASTER_KEY` (or `COGMO_MASTER_KEY_FILE`) for every subsequent invocation.

2. **Run the guided setup wizard** — applies migrations, seeds the default user/profile, and prompts for credentials:

   ```bash
   docker run --rm -it --network cogmo \
     -v /var/lib/cogmo:/var/lib/cogmo \
     -e DATABASE_URL=postgresql://... \
     -e COGMO_MASTER_KEY=... \
     -e HINDSIGHT_URL=http://hindsight:8888 \
     -e HINDSIGHT_API_KEY=... \
     -e TEMPORAL_ADDRESS=temporal:7233 \
     ghcr.io/iskhakovt/cogmo:<version> setup
   ```

   The wizard validates credentials live (Anthropic/OpenAI `/v1/models`, Telegram `getMe`, Tavily ping, GitHub `/user`, Claude Code OAuth, Hindsight `/health`). An LLM, Claude Code or voice credential that fails validation can still be saved after a warning; fal.ai has no cheap check, so its key is stored unvalidated. It is re-runnable — running it again on an existing deployment lets you add a channel, rotate a key, or swap providers. Use `--reset secrets|channels|all` to wipe scoped state and re-prompt. See [`design/setup.md`](design/setup.md) for the full UX contract.

3. **Start the long-running process:**

   ```bash
   docker run -d --name cogmo --network cogmo \
     --restart=unless-stopped \
     --stop-timeout 60 \
     -e DATABASE_URL=postgresql://... \
     -e COGMO_MASTER_KEY=... \
     -e HINDSIGHT_URL=http://hindsight:8888 \
     -e HINDSIGHT_API_KEY=... \
     -e TEMPORAL_ADDRESS=temporal:7233 \
     -e S3_ENDPOINT=... -e S3_BUCKET=... -e S3_ACCESS_KEY=... -e S3_SECRET_KEY=... \
     -v /var/lib/cogmo:/var/lib/cogmo \
     -p 127.0.0.1:9090:9090 \
     ghcr.io/iskhakovt/cogmo:<version>
   ```

   The default `CMD` is `serve`. The process applies pending migrations, checks Temporal's namespace, starts each configured channel adapter (e.g. Telegram long-polling), starts the Temporal worker (`temporal worker running` in the log), and serves the web UI and `/health` on `0.0.0.0:9090` inside the container.

## Subcommands

The image entrypoint dispatches based on the first arg:

| Command | Purpose |
|-|-|
| `serve` *(default)* | Run the long-lived agent process. |
| `setup` | Interactive guided setup wizard. Idempotent. Required on first run; re-run any time to change credentials or add a channel. |
| `setup --reset secrets\|channels\|all` | Wipe scoped state before prompting. |
| `setup --non-interactive` | Read the provider, Telegram and optional credentials from `COGMO_*` env vars instead of prompting; validates everything before writing. See [`design/setup.md` → Non-interactive mode](design/setup.md#non-interactive-mode). |
| `seed` | Apply migrations and seed the default user, profile, and direct and web channels. `setup` does this and more; prefer it. |
| `gen-key` | Print a fresh `COGMO_MASTER_KEY` to stdout. |
| `web-token` | Print the web UI login token, derived from `COGMO_MASTER_KEY`. |
| `provider`, `model` | Add, list, change and remove LLM providers and model routing rows without re-running the wizard ([`design/setup.md` → Post-setup CLI](design/setup.md#post-setup-cli)). |
| `secrets set <name>` | Replace a stored secret in place, such as `llm_provider:anthropic` or `telegram_bot_token`, or store a new one for a skill or a tool server. See [Replacing a secret](#replacing-a-secret). |
| `profile` | List the profiles with their tool sets (`list`), replace one's tool set (`tools <profile> <tool>...`) and mark one private (`private <profile> --yes`), org profiles included; see [Profiles](#profiles). |
| `mcp private <server>` | Offer a tool server's tools only to private profiles that name it; see [A private tool server](#a-private-tool-server). |
| `mcp approve <server> <tool> [--revision <hash>]` | Show all that changed in a tool since you approved it, and, with the `--revision` it prints, approve it. For a change too large for a chat. |
| `mcp trust <server>` | Let a stdio tool server run. It is a program with Cogmo's own rights, so it can read Cogmo's secrets; untrusted, it doesn't start. A server reached over HTTP needs none. |
| `subagent`, `image-provider`, `image-model` | Manage sub-agents, image providers and image models. |
| `skills` | Register, approve, deny, roll back, deregister and list skills, and run a wasm-tier one. `skills egress-check` and `skills rotate-egress-ca` serve the [egress proxy](#skills-runtime). |
| `connector` | Add a connector and print its token once, rotate or revoke its token, and list connectors. See [Connectors](#connectors). |
| `direct-client` | Add a Direct client and print its token once, rotate or revoke its token, and list clients. See [Direct clients](#direct-clients). |
| `coding cancel <task-id>` | Cancel a coding task that has not ended, freeing its repo's admission slot. A run working on it stops at its next status change, and a PR it was already opening can still open: close that by hand. A task stopped at `awaiting_approval`, `pending_verify` or `pending_fix` keeps its worktree. `coding list` shows each task's full id. |
| `coding list` | List coding tasks, newest first: full id, status, repo, created time and the start of the goal, tab-separated. While a task waits for a package index that is down, its status reads `verifying (install retried at <time>)`. |
| `turn wake <conversation-id>` | Record a wake for a conversation whose pending messages nothing answers; the running `serve` publishes it. With no pending message it records nothing and says so; an unknown conversation exits 1. |
| `turn resume\|abandon <conversation-id>` | `resume` retries the conversation's paused turn now. `abandon` fails its held turn, paused or running, and asks no confirmation. Both reach the turn through Temporal. |
| `pipeline resume <run-id>` | Restart the stage a pipeline run stopped at, or the timeout and reminders of the checkpoint it waits at. |
| `schedules fires list\|retry\|discard` | `list` shows the scheduled-task fires nothing claimed, and those skipped in the last 24 hours. `retry <fire-id>` tries to admit an owed fire now, which can also settle it as skipped (expired, superseded, or no channel to answer on); `discard <fire-id>` skips it unrun. |
| `events owed list\|retry\|discard` | `list` shows the owed events the publisher refused (id, event id, name, reason, issues, age; never the event's data) and how many wait to be published. `retry <event-id>`, after deploying a fix, returns a refused event to pending, and a running `serve` tries it again, `list` showing it if it is refused again; `discard <event-id>` deletes the refused row unpublished. Either clears the `events:owed` check's `failed` warning once no refused event is left ([`design/owed-events.md`](design/owed-events.md#states-confirmed)). |
| `temporal rebuild` | Record that a new, empty Temporal namespace replaces the last one; the next `serve` re-arms unfinished work. See [Losing Temporal's databases](#losing-temporals-databases). |
| `observer backlog` | List the conversations with turns the Observer hasn't read and how many each has. Changes nothing without `--send`, which has a running `serve` read them, oldest conversation first, as far as the Observer's daily budget of about 400 extraction calls allows; run it again the next day for the rest. |
| `memory audit\|review\|decide\|repair` | Check who the stored memories come from, record where nothing says, and repair the bank to match, with `serve` stopped. See [Repairing older memories](#repairing-older-memories). |
| `migrate-skills-remote` | One-off data migration; run `cogmo migrate-skills-remote --help`. |

`serve` logs to stdout. Every other command logs to stderr, so its stdout carries only its output.

### Replacing a secret

`cogmo secrets set <name>` replaces the value of a secret that is already stored, and leaves everything that uses it as it is: a provider keeps its models, and Telegram its chats. It reads the value from standard input, never from an argument. Put it in a file only you can read, pass `-i` and not `-t`, and delete the file afterwards:

```bash
# While the container runs
docker exec -i cogmo node dist/main.js secrets set telegram_bot_token < token.txt
# While it is stopped, as in a restore: with the network, volumes and settings `serve` has
docker run --rm -i --network cogmo … ghcr.io/iskhakovt/cogmo:<version> secrets set telegram_bot_token < token.txt
```

An empty value is refused. So is a name that isn't stored, with the names that are, unless it is a new secret for [a tool server](#a-tool-servers-secret) or [a skill](#a-skills-own-secret). The value isn't checked with its provider.

**Restart `serve` afterwards.** The Claude Code token, voice keys and the secrets skills read apply from their next use, but for anything else it may go on using the old value until then.

A GitHub identity (`github_identity:<name>`) is replaced with `cogmo setup`, and the skills egress proxy's CA (`egress-ca/<n>`) with `cogmo skills rotate-egress-ca`.

A provider's key is `llm_provider:<name>` or `image_provider:<name>`, except the built-in fal's, `fal_api_key`, and that of a provider the upgrade to the Temporal major left on its earlier row. This shows which row each uses:

```sql
SELECT 'llm' AS kind, p.name, s.name AS secret FROM llm_providers p JOIN secrets s ON s.id = p.secret_id
UNION ALL
SELECT 'image', p.name, s.name FROM image_providers p JOIN secrets s ON s.id = p.secret_id;
```

A skill or an MCP server may still read a provider's key under its old name, `<provider>_api_key`. Point it at the provider's own row instead of replacing the old one: `tavily_api_key` and `fal_api_key` are also web search's and the built-in fal's.

### A tool server's secret

A tool server's password or token never has to go through chat. Name it in the config you give `/mcp add`, as `mcp:<server>:<key>`, and store it with `cogmo secrets set` before you approve the server:

```
/mcp add mail {"transport":"http","url":"https://mail.example/mcp","headers":{"Authorization":{"kind":"secret","name":"mcp:mail:authorization"}}}
```

```bash
# The file holds the header's whole value, such as: Bearer <token>
docker exec -i cogmo node dist/main.js secrets set mcp:mail:authorization < authorization.txt
```

A new `mcp:` secret is stored only when a server's config refers to it.

### A skill's own secret

Store a key a skill needs as `skill:<key>`, where the key is up to 64 lower-case letters, digits, `-` and `_`, starting with a letter or digit:

```bash
docker exec -i cogmo node dist/main.js secrets set skill:weather < weather-key.txt
```

The skill lists that name under `secrets` in its `SKILL.md`. With the skills egress proxy on, add a `binding` and the skill's code never holds the key:

```yaml
secrets:
  - name: skill:weather
    binding:
      destination: https://api.weather.example/*
      location: header
      header: "X-Api-Key: {{value}}"
```

Any skill that lists the name can use the secret, so check the secrets a deploy's message lists before you approve it. The exception is a name a [private tool server](#a-private-tool-server)'s config also uses: no skill gets that one. A mistyped name isn't caught here: the skill's run fails, naming the secret it lacks.

### Profiles

A profile's tool set is a list of tool names and patterns; a tool is offered when any one of them matches it. A new list replaces the whole old one; a tool added is offered from the next turn, and one removed stops at the next call. The profile setup makes is `assistant`:

```bash
docker exec cogmo node dist/main.js profile list
docker exec cogmo node dist/main.js profile tools assistant                                        # show
docker exec cogmo node dist/main.js profile tools assistant web_search fetch_url 'mcp__github__*'  # replace
docker exec cogmo node dist/main.js profile tools assistant --none                                 # no tools
```

Quote patterns, or the shell may expand them. `*` allows every tool, those of tool servers and skills added later included. An exclusion takes nothing away from the entries beside it: `'*' '!mcp__github__*'` still allows every tool. To keep one out, list the ones you want.

**A private profile** is for data that must not reach your other profiles, such as a mailbox behind a tool server ([`design/agents.md` → Private Profiles](design/agents.md#private-profiles-confirmed)). Create it in chat with `/profile new mail`, name its tools, then mark it:

```bash
docker exec cogmo node dist/main.js profile tools mail memory_recall 'mcp__mail__*'
docker exec cogmo node dist/main.js profile private mail         # says what would change
docker exec cogmo node dist/main.js profile private mail --yes   # marks it
```

Nothing from its conversations goes to long-term memory, learned rules, core memory or the file workspace, and they can't be switched to another profile. It is offered only the tools its set names in full, and one server's by a pattern that spells the server out: `*` offers nothing. Once one exists, two things change for every profile: the file tools and skills no longer reach the images, documents and voice clips stored beside the workspace, and the Telegram bot sends its messages without link previews. The command warns about each named tool that may send what the profile reads somewhere else. The mark is permanent, and the profile new chats start with can't have it. A release without the mark ignores it, so don't run an older one on this database.

The mark is on the profile, not on its tool servers: mark those [too](#a-private-tool-server).

### A private tool server

A mailbox, or any other data you want in one profile only, takes a private server and a private profile. Set them up in this order, so that no other profile is ever offered the server's tools:

1. In chat, add the server, naming its credential rather than giving it:

   ```
   /mcp add mail {"transport":"http","url":"https://mail.example/mcp","headers":{"Authorization":{"kind":"secret","name":"mcp:mail:authorization"}}}
   ```

2. Mark the server, then store the credential. From the mark on, no `*` offers its tools and no skill can read its secrets:

   ```bash
   docker exec cogmo node dist/main.js mcp private mail
   # The file holds the header's whole value on one line, such as: Bearer <token>
   docker exec -i cogmo node dist/main.js secrets set mcp:mail:authorization < authorization.txt
   ```

3. In chat, create the profile with `/profile new mail`, answer the bot's questions about its prompt and model, and reply `save`. Then give it its tools and mark it:

   ```bash
   docker exec cogmo node dist/main.js profile tools mail memory_recall 'mcp__mail__*'
   docker exec cogmo node dist/main.js profile private mail --yes
   ```

4. In chat, connect with `/mcp approve mail`, then approve each tool you want with `/mcp approve mail <tool>`. Leave out one that sends unless you mean to allow it: text in a mail can try to talk the model into using it.

5. In chat, start a conversation under the profile with `/new mail`.

Only removing the server takes its mark off. One added again under the name starts without the mark. For a server already in use, issue a new credential after marking it: a skill could have read the old one.

## Web UI

`serve` serves a browser cockpit (chat and admin screens) on the same port as `/health`. Log in with the token `cogmo web-token` prints; it is derived from `COGMO_MASTER_KEY`, stored nowhere, and changes only when the master key does. A login becomes a server-side session that lasts `WEB_SESSION_TTL_DAYS`.

The app's auth is defense in depth, not the boundary. Keep the port off the open network: publish it on loopback only (`-p 127.0.0.1:9090:9090`) and reach it only through a proxy on the same host or a sidecar. The session cookie is `__Host-`-prefixed and `Secure`, so serve the UI over HTTPS (a reverse proxy, `tailscale serve`, `cloudflared`). See [`design/web-ui.md`](design/web-ui.md).

## Direct clients

A Direct client is a program that sends turns over HTTP, such as a terminal console or an automation ([`design/transport/direct-ingress.md`](design/transport/direct-ingress.md)). Register each with `cogmo direct-client add <name>`, which prints its bearer token once; `rotate` replaces the token and `revoke` retires the client, and either stops the old token at once. The client posts to `POST /api/direct/messages` with `Authorization: Bearer <token>` and an `Idempotency-Key` header, and retries with the same key. With the same token it reads a message's status at `GET /api/direct/messages/{inboundMessageId}`, reads replies at `GET /api/direct/replies?after=<position>&wait=<seconds>`, a long poll of up to 25 seconds that answers the entries after `position` and the position to read on from, and starts a new conversation at an address with `DELETE /api/direct/sessions/{address}`. Feed entries are kept `DIRECT_REPLY_RETENTION_DAYS`.

The routes answer wherever the web port does, so the same rule holds: keep the port off the open network, and reach it over loopback, a tailnet or a TLS-terminating proxy, since the token crosses in the request.

## Connectors

A connector is a process outside cogmo that dials in to run part of its work elsewhere ([`design/connectors.md`](design/connectors.md)). Set `CONNECTOR_PORT` to serve them, then register each with `cogmo connector add <name> --kind coding`, which prints its bearer token once. `rotate` replaces the token and `revoke` retires the connector; either ends the connector's open session within 30 s, or 95 s while cogmo can't read its database.

The token crosses the connection in cleartext (h2c). As with the web UI, keep the port off the open network: publish it on loopback (`-p 127.0.0.1:<port>:<port>`) and reach it through a tailnet or a TLS-terminating proxy that speaks HTTP/2 to cogmo.

## Health check

`GET /health` on port 9090 returns 200 with an `application/health+json` body (IETF draft schema: `status`, `version`, `description`, `notes`, and `releaseId` when `GIT_SHA` is set), sent with `Cache-Control: no-store`. `status` is `warn` when a liveness check warns, such as a Telegram receive loop that has failed, stalled or wedged, another poller on the bot token, a Temporal workflow whose tasks keep failing, a cron that has stopped completing runs on schedule, memory recall that keeps failing, a Hindsight operation that has stopped moving, or a channel row this build has no adapter for, and `pass` otherwise ([`design/liveness.md`](design/liveness.md)). It answers 200 either way, so a supervisor probing the status code restarts cogmo only once the process stops answering, and a Postgres blip will not flap the container. Wire that to your supervisor (Docker `HEALTHCHECK`, k8s `livenessProbe`, systemd, etc.), and alert on `status` with a prober that reads the body, such as Gatus with `[BODY].status == pass`.

A request with a valid web UI session also gets `checks`: entries keyed by check, such as `telegram:polling` (one per Telegram channel), `crons:heartbeat` (one per cron), `memory:recall`, `memory:operations` and `workflows:stalled`, each with its `status`, a `reason` and `output` when it warns, and, for some, an `observedValue`, such as the seconds since a receive loop's last progress or a cron's last completed run. Without a session, or when the session lookup fails or takes over 2 s, the body carries no `checks`. Each change of verdict also logs one line, `liveness check warn` or `liveness check pass`.

### Memory checks

| Entry | Warns when | What to do |
|-|-|-|
| `memory:recall` | `failed`: a recall failed, or cogmo just started, and three test recalls a minute apart failed too. Until one works, turns skip auto-recall and answer without memories; the agent is told so. | Read Hindsight's log: usually its embeddings provider or its [reranker](#hindsight-reranker). It passes by itself within about a minute of the fix. |
| | `flapping`: three recalls in a row failed although a test recall worked each time. Auto-recall still runs. | Read `detail` on the `liveness check warn` line in cogmo's log: the last failure's class, HTTP status and code. |
| `memory:operations` | `wedged`: a Hindsight operation has been in `processing` for an hour without moving. If it is a consolidation, no later one runs, though memories are still written and recalled. | See below. |
| | `stale`: cogmo couldn't list Hindsight's operations for five minutes. | Check that Hindsight is up and answers with cogmo's key. |

For a `wedged` operation, run `hindsight-admin worker-status` in the Hindsight container; it names each operation, its worker and its last update. Then do one of:

- **A running Hindsight uses that worker id:** a very slow model can hold one batch this long, so give it time first. If it still doesn't move, restart Hindsight, which takes back the operations under its own id, and run `worker-status` again.
- **No running Hindsight uses it:** `hindsight-admin decommission-worker <worker-id>` returns its operations to the queue. Never run it for an id in use: it releases everything under that id, and work in hand would run twice.

cogmo never releases an operation itself.

Set `HINDSIGHT_API_WORKER_ID` to a fixed name, one per Hindsight worker. A restarted Hindsight takes back the operations held under its own name, but the default name is the container's hostname, which changes when the container is recreated.

## Stopping

On `SIGTERM`, `serve` stops publishing owed events (up to 3 s; an unfinished publish is left to the next process), then stops the Temporal worker, giving its activities in flight 5 s, and tears down its own connections. The whole stop takes at most 48 s, or 53 s with the skills egress proxy on. A workflow resumes from its history once a worker is back. An activity cut short runs again if it has attempts left; one that gets a single attempt, such as a coding session, has failed, and its workflow handles that. If the Temporal worker fails, `serve` tears down and exits non-zero; otherwise it exits 0 even when a teardown step failed, and logs which ([`design/infrastructure.md` → Shutdown](design/infrastructure.md#shutdown-confirmed)). Docker's default stop grace is 10 s before `SIGKILL`, which can cut that teardown short and have Telegram redeliver the last batch of messages. Give the container 60 s with `--stop-timeout 60` on `docker run`, `stop_grace_period: 60s` in compose, `terminationGracePeriodSeconds: 60` in Kubernetes, or `TimeoutStopSec=60` for a systemd unit.

A step that fails is logged and the rest still run. When a container teardown doesn't finish, the instance row is left open so the next boot reaps what it left.

## Observability

Cogmo emits OpenTelemetry traces, metrics, and trace-correlated logs when an OTLP endpoint is configured. With `OTEL_EXPORTER_OTLP_ENDPOINT` unset the SDK isn't loaded at all; set, it exports OTLP over HTTP/protobuf, which every common backend takes without a separate Collector.

### What you get

**Traces.** A function, the chat turn and the pipeline stage among them, has one trace per activity attempt, under a `RunActivity:<activity>` span that ends when the activity returns or throws and holds the workflow, run and activity ids and, for an attempt whose activity threw, its scrubbed failure ([Correlating a run's activities](#correlating-a-runs-activities)). Its children:

- `chat` spans with the `gen_ai.*` semantic conventions (`provider.name`, `request.model`, `usage.input_tokens`/`output_tokens`/`cache_*`, `response.finish_reasons`). `usage.input_tokens` is the whole prompt, with the `cache_*` counts as subsets of it.
- `memory.recall` and `memory.retain` spans (`memory.hit`, `memory.count`; a batch retain carries the count it sent).
- Auto-instrumented HTTP and undici: outbound calls (Anthropic, OpenAI, Hindsight, fal.ai, Tavily, Telegram), and the requests cogmo serves. The span of `DELETE /api/direct/sessions/{address}` carries that route as its `url.path`, since the path names the client's address.

A failed `chat` or `memory.recall` span records the error's class, HTTP status, known code and stack frames (`error.type`, `cogmo.error.*`, an `exception` event with no message; `cogmo.llm.error_code` on `chat`), and a failed retain only its `error.type`: an error's message can quote a prompt, a provider's reply or the content Hindsight rejected.

**Metrics.** A collector between cogmo and the backend needs a metrics pipeline on its OTLP receiver, or it refuses every one ([design/liveness.md → Alerting](design/liveness.md#alerting-confirmed)).

| Metric | Labels | What it says |
|-|-|-|
| `cogmo.check.status` gauge | `check`, `component_id`, `status` ∈ `pass`/`warn` | Each [health check](#health-check) entry as a state set: 1 for its current status, 0 for the other. **Alert when a `warn` series is 1 for 5 minutes.** |
| `cogmo.memory.recall.failures` counter | `bank_id` | Turns that went on without memories, once per preparation attempt: auto-recall failed, or was skipped while [`memory:recall`](#memory-checks) has it down. **Alert on a sustained non-zero rate.** A reranker failover isn't counted ([Hindsight reranker](#hindsight-reranker)). |
| `cogmo.prompt.prefix_violations` counter | `site` ∈ `turn`/`iteration`/`stage` | Requests or histories that changed with no known cause ([design/prompt-caching.md → Head check](design/prompt-caching.md#head-check-confirmed)). A sustained rate means requests are rebuilt differently from how they were sent; a warning names the first row or iteration that differs. |
| `cogmo.prompt.server_mismatches` counter | `type`, `reason`, `site` | Thinking blocks the provider reported dropping, or letting through on a failed binding check. `prefix_binding_mismatch` means a request edited history its thinking was bound to. |
| `cogmo.owed_events.oldest_pending_age` gauge | | Age in seconds of the oldest pending event, 0 when none is pending. Refused events aren't counted. |
| `cogmo.flow.lane_alarms` counter | `kind` | Temporal lanes past their backlog threshold, or unable to continue as new. |
| `cogmo.llm.tokens` counter | `type` ∈ `input`/`output`/`cache_read`/`cache_create`, `model`, `provider` | The four types are disjoint: the prompt's size is `input + cache_read + cache_create`, for OpenAI-compatible providers too. |
| `cogmo.agent.iterations` histogram | `model` | Recorded loop iterations per finished turn. |
| `cogmo.debounce.wait_ms` histogram | `kind` | Age of a burst's last arrival when its trigger is read. |
| `cogmo.agent.reply_announce_failures` counter | `reason` ∈ `refused`/`unreachable` | Replies whose `response/ready` was refused, or whose publication couldn't be confirmed. |
| `cogmo.attachments.placeholders` counter | `reason` | Placeholders made for attachments: one on arrival, or one for a path that can't be read later, repeated only after a restart or once the reader has forgotten the path. |
| `cogmo.core_memory.edits` counter | `key` ∈ `identity`/`user_profile`/`active_projects`/`preferences`/`other`; `target` ∈ `shared`/`unclassed`/`class`/`override` ([scopes](design/memory.md#core-memory-scope-by-profile-class-confirmed)); `change` ∈ `created`/`updated`/`deleted` | `core_memory_update` writes that changed a block, counted after the commit, at most once. Operator deletes (`/classes unrestrict`, deleting a class) aren't counted. |

**Logs.** Lines logged inside a span carry `trace_id`, `span_id` and `trace_flags`, so they correlate from the log stream alone. Exporting them over OTLP as well is opt-in (`OTEL_LOGS_EXPORTER=otlp`): a failed LLM request is logged with its URL, its headers, of which only known credential headers are redacted, and up to 100 KB each of the request's and the response's body. A database error under `err` is written as its class and stack frames, with its SQLSTATE or network code and constraint when it is in the chain of causes: its text quotes the statement's parameters and the row.

### Secrets in URLs

Telegram's Bot API authenticates by URL path (`/bot<id>:<secret>/<method>`, and `/file/bot<id>:<secret>/…` for downloads), so the bot token is part of every Telegram request URL. Cogmo redacts it before anything leaves the process, so a backend that takes OTLP directly needs no scrubbing of its own:

- **Spans.** The trace exporter is wrapped (`apps/server/src/otel-redaction.ts`). URL attributes (`url.full`, `url.original`, `http.url`, `http.target`) are exported without their query or fragment, and `url.query` and `url.fragment` are dropped, so a query-string credential never reaches a URL attribute, whatever its parameter is called. In every string — names, status messages, attributes, `exception.message` and `exception.stacktrace` — `bot<id>:<secret>` path segments, after a `/` or a percent-encoded `%2F`, become `bot<redacted>`.
- **Logs.** Every serialized pino line goes through the same token redaction before it's written (`apps/server/src/logger.ts`), so the log stream and the OTLP log export carry the same redacted line. A Telegram channel's setup also registers its bot token, which every line then masks by value, raw or percent-encoded, even with no `/bot` around it.

Free text isn't cut at queries: a URL with a query-string credential inside an error message is exported as written, and so is a credential in another URL's path, such as an MCP server URL with a token in it.

### Correlating a run's activities

Each activity attempt is its own trace in your backend, so a chat turn is several: gather them by the `RunActivity:<activity>` spans' `temporalWorkflowId`, which its attempts share. An attempt also logs a start and an end line, which carry its `trace_id`, its `workflowType`, its `runId` and the keys its arguments hold (`turnId`, `conversationId`, `iteration`) ([design/turn-workflow.md → Operability](design/turn-workflow.md#operability)).

### Configuration

Standard OTel env vars apply — Cogmo doesn't wrap them.

| Variable | Required | Notes |
|-|-|-|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | yes (to enable) | Base URL of the OTLP/HTTP receiver, e.g. `http://lgtm:4318` or `https://otlp-gateway-prod-eu-west-2.grafana.net/otlp`. |
| `OTEL_SERVICE_NAME` | recommended | Defaults to `cogmo`. Set to disambiguate multiple instances. |
| `OTEL_RESOURCE_ATTRIBUTES` | optional | Comma-separated `key=value` pairs, e.g. `deployment.environment=prod,host.name=cogmo-1`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | as needed | For backends that require auth (Grafana Cloud, etc.). |
| `OTEL_SDK_DISABLED` | optional | Set to `true` to force-off even when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Useful for one-off debugging. |
| `OTEL_LOGS_EXPORTER` | optional | `otlp` also sends log lines to the OTLP endpoint, beside traces and metrics. Unset, it is `none`: lines keep `trace_id` / `span_id` and are not exported. |
| `OTEL_NODE_RESOURCE_DETECTORS` | optional | Unset or blank, `serviceinstance,host,os,env`: the SDK's detectors in its order, without `process`, whose `process.command_args` would export a command line's arguments, such as the API key `cogmo provider add` takes. |

### Local: Grafana LGTM all-in-one

The simplest self-hosted setup: Tempo, Mimir/Prometheus, Loki and Grafana in one container.

```bash
docker run -d --name lgtm --network cogmo \
  -p 3000:3000 -p 4318:4318 \
  grafana/otel-lgtm
```

Add these to `serve`'s `docker run` ([Bootstrap sequence](#bootstrap-sequence), step 3), before the image name:

```bash
  -e OTEL_EXPORTER_OTLP_ENDPOINT=http://lgtm:4318 \
  -e OTEL_SERVICE_NAME=cogmo \
```

Open `http://localhost:3000`; the data sources are preconfigured.

### Local: SigNoz

[SigNoz](https://signoz.io/docs/install/docker/) accepts OTLP directly on 4318. Same `OTEL_EXPORTER_OTLP_ENDPOINT=http://<signoz-host>:4318` pattern.

### Managed: Grafana Cloud

Grafana Cloud's OTLP gateway accepts HTTP/protobuf only. Get the endpoint, instance ID, and token from the console (Connections → Add new connection → OpenTelemetry).

Add these to `serve`'s `docker run`, as above:

```bash
  -e OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp-gateway-prod-eu-west-2.grafana.net/otlp \
  -e OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic $(printf '%s' '<instance-id>:<token>' | base64)" \
  -e OTEL_SERVICE_NAME=cogmo \
  -e OTEL_RESOURCE_ATTRIBUTES=deployment.environment=prod \
```

In production, inject the credentials from your secret manager, as for `COGMO_MASTER_KEY`.

### Sampling

The default sampler is `parentbased_always_on` — every trace is exported. Fine at personal scale. If costs grow:

```
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.1
```

samples 10% of root traces while keeping child spans consistent.

## Updating

Back up the database, then pull the new tag and restart `serve` on it. `serve` applies pending migrations at boot under an advisory lock, so no separate migration step is needed. Migrations are forward-only.

```bash
docker pull ghcr.io/iskhakovt/cogmo:<new-version>
docker stop cogmo && docker rm cogmo
# re-run the `serve` command from "Bootstrap sequence" step 3 with the new tag
```

### Upgrading Hindsight to 1.4

Cogmo accepts Hindsight 1.3.3 to 1.4. Before 1.3.3 Hindsight merges facts whose labels only overlap, so a restricted class's fact could end up in another's observation. Cogmo 3.0 accepts 1.3.0 to 1.4 and 2.20 to 2.23 only 1.3, and older releases only what came before it, so the order matters:

1. Back up Hindsight's database.
2. Set `HINDSIGHT_API_ENABLE_KB=false` and `HINDSIGHT_API_ENABLE_SESSIONS=false` ([Hindsight](#hindsight)). If `HINDSIGHT_API_LLM_MODEL` is unset, set it: the default model for some providers changed in 1.3.2.
3. On a Hindsight before 1.3.3, start the last 1.3 patch. It runs five migrations, which add tables and columns and change none that hold memories. From 1.3.3 on they have run already.
4. Upgrade Cogmo to its current release and confirm it runs. From a release that refuses 1.3, go through 2.23 first.
5. Start Hindsight on 1.4.1 or a later 1.4 patch, not 1.4.0 ([hindsight#7781](https://github.com/hindsightai/hindsight/issues/7781)).
6. Restart Cogmo, so that it checks the new version, and ask it about something it remembers.

**Going back to 1.3.** Start a 1.3 image, 1.3.3 or later, on the same database. An older 1.3 logs that the database is at a newer revision, skips its migrations and starts. Retain and recall were tested across 1.3.1 → 1.4.1 → 1.3.1; consolidation was not. Cogmo itself stays on 3.x: once its cutover is `done` it can't go back ([Upgrading to the Temporal major](#upgrading-to-the-temporal-major)).

### Upgrading to the Temporal major

For an upgrade from 2.x. 3.0.0, "the major" below, moved orchestration from Inngest to Temporal. The first boot of any 3.x release on a 2.x database hands work over once ([design](design/orchestration-temporal.md#cutover-proposed)). Nothing can confirm Inngest is idle, so that boot abandons what Inngest holds and re-arms what it can from the database; what it can't rebuild is lost if it is in flight ([residuals](design/orchestration-temporal.md#cutover-residuals)). Upgrade at a quiet moment: no reply being written, no coding task, pipeline stage or approval prompt in progress.

1. Set up Temporal's databases, server and namespace ([Temporal](#temporal)).
2. Stop any client that posts to Inngest's event API, such as a Direct client of the previous release: a post after the stop is lost. Then stop `serve`, then Inngest, then Redis. Keep Inngest's and Redis's data.
3. Back up the database and the skills repo (`COGMO_SKILLS_PATH`) together: the major's boot commits its toolchain to the repo and records that in the database.
4. Change the settings, keeping a copy of the previous release's for going back. Set `TEMPORAL_ADDRESS` and whichever other [Temporal variables](#temporal-connection) your setup needs. Unset `DEBOUNCE_RESUME_POLICY`, and set `SANDBOX_RUNTIME` to `runc` if it is `sysbox`: the major refuses to start on either. The Docker daemons the sandbox uses must run rootless, whichever `SANDBOX_RUNTIME` you had: otherwise move the sandbox to a rootless daemon, or set `SANDBOX_ALLOW_ROOTFUL_DAEMON=true` ([Sandbox backend](#sandbox-backend)). If you pin `COGMO_SKILLS_IMAGE`, set it to the image of the same release as Cogmo, whether or not the skills egress proxy is on: container-tier workers refuse one that speaks another supervisor protocol. Then start its `serve`. Its first boot applies migrations, records the cutover in `orchestration_cutovers`, re-arms, moves the row to `done`, and only then starts the Temporal worker and takes messages. The release itself refuses to boot over work only the previous release can finish, and says which: a coding task ([Upgrading from Daytona](#upgrading-from-daytona)) or a [pipeline run it can't carry over](#pipeline-runs-the-major-cant-carry-over).
5. Confirm: the log has `cutover re-arm done` once and `temporal worker running`; `SELECT status FROM orchestration_cutovers` reads `done`; a message is answered, crons tick, and no workflow is stuck retrying a workflow task. Then retire Inngest and Redis, and remove every `INNGEST_*` setting with its key files. Keep them until this step: going back needs them. The major ignores any left behind and names them in a warning at boot.
6. Register each Direct client stopped in step 2 with `cogmo direct-client add` and point it at the routes ([Direct clients](#direct-clients)).
7. If an LLM and an image provider share a name, an LLM provider is named `fal`, or any provider is named `tavily`, check both keys: earlier releases stored them in one row, so the later one overwrote the other. Enter a lost Tavily or fal key again with `cogmo setup`. For a provider, run `cogmo secrets set` on the row it uses ([Replacing a secret](#replacing-a-secret)), then restart `serve`.
8. Check saved prompts. A scheduled task's turn and a pipeline stage can no longer call `schedule_task`, `remove_task`, `delegate_coding`, `core_memory_update`, `register_skill`, `define_pipeline`, `activate_pipeline` or `start_pipeline` ([design](design/agents.md#turn-authority-confirmed)). The turn still runs and replies; the reply may say what was refused. Ask for the same thing in chat instead. Until pipelines have cron triggers, a pipeline can't run on a schedule. This lists the past turns that called one of these tools, newest first, each with the start of its prompt:

   ```sql
   SELECT max(m.created_at) AS called_at, i.source, call->>'name' AS tool,
     left(i.content::text, 200) AS prompt
   FROM messages m
   JOIN inbound_messages i ON i.id = m.last_inbound_message_id
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE jsonb_typeof(m.content) WHEN 'array' THEN m.content ELSE '[]'::jsonb END) AS call
   WHERE m.role = 'assistant' AND i.source <> 'user' AND call->>'type' = 'tool_use'
     AND call->>'name' IN ('schedule_task', 'remove_task', 'delegate_coding', 'core_memory_update',
       'register_skill', 'define_pipeline', 'activate_pipeline', 'start_pipeline')
   GROUP BY i.id, i.source, i.content, tool ORDER BY called_at DESC;
   ```
9. If you turn on the skills egress proxy (`COGMO_SKILLS_EGRESS_DIR`), run `cogmo skills egress-check` first. With the proxy on, a container-tier skill with no `network:` block has no network, where it reached any host before; its dependencies still install.
10. A container-tier skill can write only to `/tmp`, `$HOME`, `/var/tmp` and `/dev/shm`, which are limited to a share of its memory and emptied after each run. Change a skill that writes elsewhere, or that keeps files between runs.
11. Container-tier skills' dependency environments move to a new volume, `cogmo-skills-venvs`, which skills can only read. Each installs again at its first run. The old volume stays, unused: once you won't roll back, remove it with `docker volume rm cogmo-skills-deps-cache`. If you set `COGMO_SKILLS_DEPS_VOLUME`, unset it or give it a new name; keeping the old one works, with a warning at boot. After a rollback that kept the new volume's name in that setting, remove that volume before you upgrade again.

**Going back.** Stop every instance of the major first: a boot still running can move the row to `done`. Then read the row. While it is missing or `rearming`, the major has taken no work: restore both backups, give Temporal an empty start for a later attempt (drop and set up its two databases and its namespace again, which assumes the Temporal instance serves cogmo alone, as [Temporal](#temporal) sets it up; dropping them on a shared instance takes every other namespace with them), start Redis, then Inngest, on their kept data, then the previous release. The one case needing no restore is a boot the release refused before its migrations ran, which wrote nothing: start Redis, Inngest and the previous release. Any other failed boot may have migrated the database or committed to the skills repo, so restore. From `done` on, the way out is forward only: a restore would lose work the major has taken.

#### Pipeline runs the major can't carry over

The major refuses to start, before its migrations, while an unfinished pipeline run has a definition or recorded outputs it can't read, sits on a stage its definition doesn't have, or waits at a checkpoint whose stage isn't one with a valid configuration. Find such runs before step 2, while the previous release still runs:

```sql
SELECT r.id, r.status, r.current_stage, s.stage->>'kind' AS kind, s.stage->'gate' AS gate
FROM pipeline_runs r
JOIN pipeline_definitions d ON d.id = r.definition_id
LEFT JOIN LATERAL (
  SELECT e.stage
  FROM jsonb_array_elements(
    CASE jsonb_typeof(d.compiled->'stages') WHEN 'array' THEN d.compiled->'stages' END
  ) WITH ORDINALITY AS e(stage, position)
  WHERE e.stage->>'id' = r.current_stage
  ORDER BY e.position
  LIMIT 1
) s ON true
WHERE r.status NOT IN ('completed', 'failed', 'cancelled')
  AND (s.stage IS NULL
    OR (r.status = 'waiting_gate'
      AND (s.stage->>'kind' IS DISTINCT FROM 'gate'
        OR jsonb_typeof(s.stage->'gate') IS DISTINCT FROM 'object')));
```

It returns no row on a healthy database. It checks the run's current stage alone, and not that the stage's configuration is valid; the major's refusal names any run it misses, such as one whose definition or outputs it can't read. End each run it returns:

- A `waiting_gate` run with a keyboard: tap **Cancel**.
- Any other, or one a tap doesn't end:

  ```sql
  UPDATE pipeline_runs SET status = 'failed', failure_reason = 'unknown_stage'
  WHERE id = '<run-id>' AND status NOT IN ('completed', 'failed', 'cancelled');
  ```

If the major has already refused, it wrote nothing: start the previous release as **Going back** above says, end the runs it named, and repeat from step 2.

#### Upgrading from Daytona

The major removes the Daytona sandbox backend ([design](design/sandbox.md#operator-upgrade-confirmed)). It refuses to start with `SANDBOX_BACKEND=daytona` set. Until it has migrated the database, it also refuses, before its migrations, while a coding task the Daytona backend ran is unfinished, and names those tasks.

1. Before stopping `serve` (step 2 above), let every coding task finish, or cancel it with `cogmo coding cancel <task-id>`. A cancelled task keeps only what it pushed to its run branch.
2. While it is stopped, set up the Local-Docker backend ([Sandbox backend](#sandbox-backend)), or leave `SANDBOX_RUNTIME` unset to run without a sandbox. Remove `SANDBOX_BACKEND=daytona`, `DAYTONA_API_URL`, `DAYTONA_ORGANIZATION_ID` and `COGMO_DAYTONA_API_KEY`.
3. Start the major. If it refuses over open tasks, go back as **Going back** above says, with the previous release's configuration, and repeat from step 1.
4. Once the cutover is `done`, clean up:
   - **Run branches.** On each coding repo's remote, fetch what is worth keeping from the `cogmo/run/<task-id>` branches of this deployment's tasks and delete them. A remote another deployment shares holds its run branches too.
   - **Daytona.** A task cancelled while awaiting plan approval may still have its sandbox: take what you want from it first. In an organization only this deployment uses, delete every sandbox labelled `cogmo.task` and every `cogmo-*` snapshot. In a shared one, delete the sandboxes whose `cogmo.task` is one of this deployment's task ids, and leave the rest to the organization's owner: a snapshot records no deployment, and a skill check labels its sandbox with a random id.
   - **The key.** Last, revoke the Daytona API key unless another deployment or a provider uses it. The `daytona_api_key` secret stays; nothing in the sandbox reads it.

Going back is the restore above, with the previous release's configuration, and ends where it does: at `done`.

### Upgrading from 3.0.0

A coding task's tests run without credentials from 3.1.0 on ([design](design/coding-delegation.md#tests-without-credentials-confirmed)).

1. Before stopping `serve`, let every coding task finish, or cancel it with `cogmo coding cancel <task-id>` (`cogmo coding list` shows them) and delegate it again after the upgrade. A task stopped while its tests run, or before their result is pushed, fails. So does a task on the skills repo that was planned before the upgrade and has yet to run its tests: approving its plan afterwards runs the author, then fails.
2. Back up the database and the skills repo (`COGMO_SKILLS_PATH`) together. 3.0.0 starts on an upgraded database, but can't add a coding repo to it, so going back means [restoring the backup](#restoring-cogmos-database).
3. Check each coding repo's verify command, except the skills repo's, which Cogmo sets. It runs in a container of its own, with no git token, no Claude token and nothing the author's session left in its home directory. Git-ignored files in the worktree, such as `node_modules`, are copied in. A command that needs anything else must fetch it itself.

### Repairing older memories

The release that adds `cogmo memory` shows a profile only memories that say who they come from. Those stored before it that don't say are hidden from every profile until you decide, and an observation built from a memory of several classes can still show with one of them. Do this once, before the new release's first `serve` ([design](design/memory.md#repairing-older-memories-confirmed)). Every command below runs in the new image, as [Replacing a secret](#replacing-a-secret) shows for a stopped container, with one more mount, a directory only the container's user can read ([ownership](#bind-mount-permissions)):

```bash
sudo install -d -m 700 -o 1000 -g 1000 /srv/memory-audit
docker run --rm --network cogmo … -v /srv/memory-audit:/audit ghcr.io/iskhakovt/cogmo:<version> memory audit --dir /audit
```

1. Stop `serve`, and anything else that writes to Hindsight. Restart Hindsight with `HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false`, on its workers too if they run separately, and leave it running. It then rebuilds observations only when the repair asks, and the repair refuses to run otherwise. If you gave the bank its own `enable_auto_consolidation`, remove that until you are done.
2. **Audit:** `memory audit --dir /audit`. It changes nothing. It saves an inventory and lists the documents in groups: what is wrong, the origins they name, who spoke, when they were written, and whether that was before your oldest class. "Before the oldest class" is only a hint, since a class you deleted may be older. If Hindsight still has work, it says so: let it finish and run it again.
3. **Look:** `memory review --dir /audit --group <id>` writes the group's memories, what was said beside them and the text they came from to a file in the directory, and prints only ids and dates. `--document <id>@<digest>`, as that list names it, does the same for one.
4. **Decide**, for a group or a document: `memory decide --dir /audit --group <id> --origin unclassed`, `--origin class:<name>`, or `--origin withhold`, which keeps the memory and shows it to no profile. Decide the group first and its exceptions after it, by `--document`: the last decision counts. After another audit, a group or document that changed has another name, so look at it again. `--undecided --origin withhold` withholds the rest, and you can decide those later.
5. **Check:** `memory repair --dir /audit` says how many documents each origin gets and changes nothing.
6. Back up Hindsight's database and Cogmo's, together.
7. **Repair:** `memory repair --dir /audit --apply`. It marks as stored what Hindsight had taken from Cogmo before `serve` stopped, corrects the labels, then has Hindsight delete and rebuild every observation of the bank, which calls its model for all your memories. An observation may have picked up text from a memory its label doesn't admit to, so none is kept. The command waits for it, up to `--timeout-minutes` (60) each time, then checks every row. If it stops or fails, run it again: it does what is left. Use the same directory until it has verified.
8. Once it prints `Repaired and verified`, restart Hindsight without the setting of step 1, or new memories get no observations. Only then start `serve`. To give up instead, restore both backups of step 6 and undo step 1. To try again after that, start from a new audit.

If it reports `changed since the audit`, something wrote to the bank. Audit again: your decisions on unchanged documents stay. A document listed as `changed_since_decision` holds something you haven't seen under an id you decided on, so decide it anew, whatever its label says. If the repair lists observations as wrong, audit and repair again, which rebuilds them all.

If it says Hindsight took some turns only in part, the facts it lacks are in the file it names, and nothing stores them: tell Cogmo again what you want kept.

Conversations the Observer hadn't read when you upgraded, and memories still waiting to be classified, are stored without an origin and hidden, since nothing recorded which class they were spoken under. Once it has read them, do all of this again for those.

The directory holds memory text. Delete it once you have nothing left to decide.

### Rolling back with a skill draft open

For a rollback from 3.2.0 or later, the first with skill drafts. To 3.1.0, nothing needs doing first: an open draft waits there, its cards' buttons do nothing, and the first hourly sweep after you upgrade again takes it on. An owed `skills/draft.wake` is listed as refused meanwhile. A finished skill that waits for approval can be denied there but usually not approved: 3.1.0 commits its own toolchain to the skills repo when it starts, and an approval needs the version it was written on. After upgrading again, deny it if you haven't, and tap Retry.

To an older release, whose sandbox runs a skill's tests beside the credentials that push its code, stop `serve` first, so that no draft starts another task. Then list the drafts' unfinished tasks and cancel each with `cogmo coding cancel <task-id>` before you start the older release:

```sql
SELECT id, status FROM coding_tasks
WHERE trigger_source = 'skill_draft' AND status NOT IN ('pr_open', 'failed', 'cancelled');
```

### Boot refuses the skills repo

Every boot makes sure the database's one `skills_repo_layout` row names the commit on the skills repo's `main` that moved the skills to `skills/<name>/`, and writes the row if it is missing or stale. Where it can't tell which commit that is, `serve` doesn't start, nor does any command that uses the database, `setup`, `seed` and `skills egress-check` aside. The message starts with `migrateSkillsLayout:`.

| Message | Cause | Fix |
|-|-|-|
| `main's history merges more than one layout commit … <shas>` | The row is missing or stale, and `main` merged histories that each moved the skills. | Record the commit the skills moved in, with `psql`, then start `serve`: `INSERT INTO skills_repo_layout (singleton, layout_commit_sha) VALUES (true, '<sha>') ON CONFLICT (singleton) DO UPDATE SET layout_commit_sha = EXCLUDED.layout_commit_sha;` |
| `skill '<name>' at <sha> has no skill files at the repo root` | The row is missing or stale, and no layout commit on `main` fits the database: the two are from different moments. | Restore the database and the skills repo from the same backup, or record the commit as above if you know it. |

If instead `serve` runs and every skill fails with `the skills repo's layout commit is not recorded`, restart `serve`: a change of the skills repo's remote died midway, and the next boot records the commit.

### Losing Temporal's databases

Use this when Temporal's databases are lost or damaged. After restoring Cogmo's own database, start from [the next section](#restoring-cogmos-database).

1. Stop every `serve`, and anything that would restart it.
2. Give Temporal an empty start: stop it, delete its data, and set up the databases, server and namespace again, the way your deployment creates them, whether by hand ([Temporal](#temporal)) or by the server's own start script. If other applications share a healthy Temporal, delete only Cogmo's namespace, naming it, since the CLI's default is another one: `temporal operator namespace delete --namespace <TEMPORAL_NAMESPACE>`, with `--yes` only where there is no terminal to confirm in. Then create it again.
3. With Temporal running, run `cogmo temporal rebuild`. It checks that the namespace is new and empty, records the rebuild, and prints how much will be re-armed. If it says the namespace doesn't exist, wait a few seconds and run it again.
4. Start `serve`. It re-arms before it takes messages. Without step 3 it refuses to start on a new namespace.
5. Confirm: the log has `cutover re-arm done` and `temporal worker running`, and a message is answered.

If `serve` refuses the namespace and you did not recreate Temporal, check `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE`.

Expect some repeats: an answer or pipeline stage that was in progress starts again, undelivered replies younger than the namespace's retention follow, up to 50 every five minutes, and a waiting checkpoint starts its timers over. Coding tasks that were running fail and say so. A message that had waited over a day needs another message, or `cogmo turn wake <conversation-id>`. If a coding task on the skills repo had just opened its pull request and `cogmo skills list` lacks the new version, fetch its branch into the skills repo and run `cogmo skills register <branch>`, which registers it as the install's owner with the default profile.

### Restoring Cogmo's database

1. Stop every `serve`, and anything that would restart it.
2. Restore the database and the skills repo from the same backup. The new host may be amd64 or arm64, whichever the old one was; a container-tier skill then needs its packages to exist for the new architecture ([design](design/skills-runtime.md#moving-between-architectures)).
3. Give Temporal an empty start, as in step 2 [above](#losing-temporals-databases), even if it is healthy: it remembers work the restored database has yet to do, and would refuse it as already done.
4. If the database was never handed to Temporal (`orchestration_cutovers` is missing or empty, as in a 2.x backup), skip this step: starting `serve` is the [upgrade](#upgrading-to-the-temporal-major), from its step 4. Otherwise run `cogmo temporal rebuild`.
5. Before starting `serve`, repeat every revocation, key change and switch-off made since the backup:
   - **Tokens and web sessions:** `revoke` or `rotate` under `cogmo connector` and `cogmo direct-client`; `DELETE FROM web_sessions;` signs everyone out.
   - **Provider, fal, voice, search and Claude Code keys, and Telegram's bot token:** `cogmo secrets set <name>` for each ([Replacing a secret](#replacing-a-secret)).
   - **Telegram's allowed users:** reconfigure Telegram in `cogmo setup` with the current ones. This deletes the channel's sessions, received messages, owed replies, boundary holds and per-chat default profiles; conversations stay. Nothing reaches an old chat until an allowed user writes there again. It fails if a skill was approved from Telegram; then clear the record of who approved each skill first, which leaves the skills approved: `UPDATE skill_deploys SET approved_by = NULL WHERE approved_by IN (SELECT i.id FROM user_identities i JOIN channels c ON c.id = i.channel_id WHERE c.type = 'telegram');`.
   - **GitHub's token:** `cogmo setup`.
   - **The egress proxy's CA:** `cogmo skills rotate-egress-ca`.
   - **Skills:** `cogmo skills list` shows which are enabled; `cogmo skills deregister <name>` switches one off.
   - **MCP servers:** `UPDATE mcp_servers SET enabled = false WHERE name = '<name>';`.
   - **Scheduled tasks:** `SELECT id, cron, next_run_at, prompt FROM scheduled_tasks WHERE enabled;`, then `UPDATE scheduled_tasks SET enabled = false WHERE id = '<id>';`. An overdue one runs as soon as `serve` starts. Disabling a task doesn't cancel a run the backup already owed, a one-off's included: `cogmo schedules fires list` shows those, and `cogmo schedules fires discard <id>` cancels one.
6. Start `serve` and confirm, as in steps 4 and 5 [above](#losing-temporals-databases).
7. Have each Direct client poll replies from position 0, and ignore approval buttons on messages sent after the backup and before the restore.

Sent messages, pushed branches, pull requests and memories newer than the backup stay in the world. Some work runs again, including the latest run of each schedule due since the backup, and one-off tasks that already ran.
