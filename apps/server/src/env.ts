import { createEnv } from "@t3-oss/env-core";
import { match } from "ts-pattern";
import { z } from "zod";
import { LITELLM_REGISTRY_URL, OPENROUTER_MODELS_URL } from "./llm/catalog-urls.js";
import { resolveEnvFile } from "./secrets/env-file.js";
import { refineTemporalTlsEnv, temporalTlsEnvFields } from "./temporal/tls.js";

/**
 * Default Cogmo-baked image references. Two cases:
 *
 *   - **Inside the cogmo container** (`process.env.VERSION` is set by the
 *     app `Dockerfile`'s `ENV VERSION=$VERSION` build arg): pull the
 *     matched-version image. `cogmo:1.46.0` always pairs with
 *     `cogmo-devbase:1.46.0` and `cogmo-skills:1.46.0`.
 *   - **Outside the container** (local `pnpm dev` / scripts / tests):
 *     pull `:latest`. `publish.yml` pushes a floating `:latest` alongside
 *     each release semver, so a fresh checkout works without a local
 *     image build. Devs iterating on the Dockerfiles override via the
 *     `COGMO_{DEVBASE,SKILLS}_IMAGE` env vars (e.g.
 *     `COGMO_SKILLS_IMAGE=cogmo-skills:dev` after a local
 *     `docker buildx bake --load skills`).
 *
 * `||` (not `??`) so an empty `VERSION=` falls back to `:latest` instead
 * of yielding a tag-less image.
 */
export function defaultDevbaseImage(): string {
  return `ghcr.io/iskhakovt/cogmo-devbase:${process.env.VERSION || "latest"}`;
}
export function defaultSkillsImage(): string {
  return `ghcr.io/iskhakovt/cogmo-skills:${process.env.VERSION || "latest"}`;
}

// Apply _FILE convention for Docker secrets before Zod validation.
// Only specific vars support this — not a global wrapper.
const resolved: Record<string, string | undefined> = { ...process.env };
for (const name of [
  "COGMO_MASTER_KEY",
  "DATABASE_URL",
  "HINDSIGHT_API_KEY",
  "INNGEST_EVENT_KEY",
  "INNGEST_SIGNING_KEY",
]) {
  const val = resolveEnvFile(process.env, name);
  if (val !== undefined) resolved[name] = val;
}

/**
 * Connector job lease in seconds, capped at 2,147,483: the longest delay
 * `setTimeout` honours is 2^31 - 1 ms, and a longer one fires at once.
 */
export const ConnectorLeaseSecondsSchema = z.coerce.number().int().positive().max(2_147_483);

/**
 * `DEBOUNCE_RESUME_POLICY`: any set value refuses boot with what replaces it.
 * `debounce` and `flush` need nothing set, since a message whose window fired
 * during a turn is answered right after it; `await_input` has no replacement.
 */
export const ResumePolicySchema = z
  .string()
  .optional()
  .superRefine((value, ctx) => {
    if (value === undefined) return;
    ctx.addIssue({
      code: "custom",
      message: match(value)
        .with(
          "debounce",
          "flush",
          () =>
            `DEBOUNCE_RESUME_POLICY is removed; ${value} needs nothing set, since messages sent during a turn are answered right after it. Unset it.`,
        )
        .with(
          "await_input",
          () =>
            "DEBOUNCE_RESUME_POLICY=await_input is no longer supported: messages sent during a turn are answered right after it. Unset it.",
        )
        .otherwise(
          () =>
            "DEBOUNCE_RESUME_POLICY is removed; TURN_BUSY_POLICY sets what happens to messages sent during a turn. Unset it.",
        ),
    });
  });

/**
 * `TURN_BUSY_POLICY`: `queue`; `interrupt` is refused until the turn workflow
 * ships it. It defaults to `queue` because `queue` is the only accepted
 * value: a deployment that sets nothing gets the one behaviour there is.
 */
export const TurnBusyPolicySchema = z
  .enum(["queue", "interrupt"])
  .default("queue")
  .refine((value) => value !== "interrupt", {
    message:
      "TURN_BUSY_POLICY=interrupt is reserved and not supported yet; set queue or leave it unset.",
  });

/**
 * A service base URL without `user:password@` — credentials go in the
 * service's key variable. The issue message never echoes the value.
 */
export const ServiceUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      // Zod refines even after `.url()` fails; `new URL` would throw here.
      if (!URL.canParse(value)) return true;
      const url = new URL(value);
      return url.username === "" && url.password === "";
    },
    { message: "must not embed credentials (user:password@) — use the service's key variable" },
  );

/**
 * A gRPC service address, `host:port`: no scheme, path or credentials. The
 * issue message never echoes the value.
 */
export const ServiceAddressSchema = z.string().refine(
  (value) => {
    const asUrl = `grpc://${value}`;
    if (!URL.canParse(asUrl)) return false;
    const url = new URL(asUrl);
    return (
      url.port !== "" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "" &&
      url.search === "" &&
      url.hash === ""
    );
  },
  { message: "must be host:port, with no scheme, path or credentials (e.g. temporal:7233)" },
);

/**
 * Full runtime env, validated at module load. Server entrypoints (`cogmo
 * serve`, `cogmo skills`) import this and get a typed `env` covering all
 * the infrastructure vars they need. Bootstrap-tier code (`logger`,
 * `with-retry`) reads `process.env` directly so a misconfigured env
 * doesn't crash logging before the real error can surface — symmetric
 * across both leaves.
 */
/** Where the model catalog refresh fetches from: an http(s) service URL, or `off`. */
export const ModelCatalogUrlSchema = z.union([
  z.literal("off"),
  ServiceUrlSchema.refine(
    (value) => !URL.canParse(value) || /^https?:$/.test(new URL(value).protocol),
    {
      message: "must be an http(s) URL",
    },
  ),
]);

export const env = createEnv({
  server: {
    NODE_ENV: z.enum(["development", "production", "test"]),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    DATABASE_URL: z.string().default("postgresql://cogmo@localhost/cogmo"),
    HINDSIGHT_URL: ServiceUrlSchema,
    /**
     * Bearer token for the Hindsight API; must equal the server's
     * `HINDSIGHT_API_TENANT_API_KEY` (verified at boot by `checkHindsightAuth`).
     */
    HINDSIGHT_API_KEY: z.string().min(1),
    /**
     * Truncation budget for recall queries, in o200k_base tokens. Must match the
     * Hindsight server's `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS` (server default:
     * 500), counted in the server's `HINDSIGHT_API_TOKENIZER_ENCODING` (default
     * `o200k_base`).
     * Bump on both sides simultaneously when long multi-turn context needs to
     * flow into the recall query — semantic search quality degrades past
     * ~1500 tokens regardless of the cap.
     */
    HINDSIGHT_RECALL_MAX_QUERY_TOKENS: z.coerce.number().int().positive().default(500),
    INNGEST_MODE: z.enum(["connect", "serve"]).default("connect"),
    INNGEST_SERVE_PORT: z.coerce.number().default(3000),
    /**
     * Web UI bind host. Default `0.0.0.0` (container convention — required for
     * published ports / orchestrator probes). The security boundary is the
     * publish/proxy layer (`-p 127.0.0.1:9090:9090`) plus fail-closed auth, not
     * the bind. Set `127.0.0.1` for a bare-metal/systemd run with no proxy.
     */
    WEB_HOST: z.string().default("0.0.0.0"),
    /** Web UI port. The web server replaces the health server on this port. */
    WEB_PORT: z.coerce.number().int().positive().default(9090),
    /**
     * Connector server bind host. Same posture as `WEB_HOST`: the token crosses
     * h2c in cleartext, so the boundary is the publish layer (host loopback, a
     * tailnet or a TLS proxy). Set `127.0.0.1` for a bare-metal run without one.
     * See design/connectors.md → Serving.
     */
    CONNECTOR_HOST: z.string().default("0.0.0.0"),
    /** Connector server port (gRPC over h2c). Unset, no connector server starts. */
    CONNECTOR_PORT: z.coerce.number().int().positive().optional(),
    /**
     * Connector job lease: how long a dispatched job waits to be accepted, and
     * an accepted job for its connector to reconnect, before it is unavailable or lost.
     */
    CONNECTOR_LEASE_SECONDS: ConnectorLeaseSecondsSchema.default(120),
    /** Absolute web-session TTL (days). */
    WEB_SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
    /**
     * Filesystem root of the built SPA (`apps/web/dist`) served by sirv. sirv
     * 404s gracefully when absent (PR1 ships no dist; PR2 adds it).
     */
    WEB_STATIC_ROOT: z.string().default("./apps/web/dist"),
    /**
     * Dev escape hatch: drop the `__Host-` prefix + `Secure` so the session
     * cookie works on plain `http://localhost` (Chrome/Safari reject
     * `__Host-`+`Secure` there). Local dev only — prod leaves this unset for the
     * hardened cookie. Same `"true" | "1"` semantics as `INNGEST_DEV` (no
     * `z.coerce`).
     */
    WEB_INSECURE_COOKIES: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * Dev escape hatch for the SSE chat stream. When the SPA is served by the
     * Vite dev server on a different origin than the API, its EventSource hits
     * the API cross-origin (the Vite proxy can't hold a long-lived SSE open).
     * Set to the SPA's dev origin (e.g. `http://localhost:5173`) so the API
     * answers a matching `Origin` with credentialed CORS. Origin only
     * (`scheme://host:port`) — a value with a path never matches the browser's
     * `Origin` header, so CORS silently stays off. Local dev only — prod serves
     * the SPA same-origin and leaves this unset (no CORS, locked down).
     */
    WEB_DEV_ALLOW_ORIGIN: z.string().url().optional(),
    // `z.coerce.boolean()` is JS-truthy on any non-empty string —
    // `INNGEST_DEV=false` or `INNGEST_DEV=0` would both come out `true`,
    // which would force Dev mode in production and disable the SDK's
    // Cloud-mode signature verification. Match the explicit "true" / "1"
    // semantics the original raw-`process.env` check used.
    INNGEST_DEV: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * Keys the self-hosted server was started with. Optional only for
     * `INNGEST_DEV`; `cogmo serve` refuses to start without both
     * (`checkInngestAuth`).
     */
    INNGEST_EVENT_KEY: z.string().optional(),
    INNGEST_SIGNING_KEY: z.string().optional(),
    INNGEST_BASE_URL: ServiceUrlSchema,
    /** The Temporal frontend's gRPC address (design/orchestration-temporal.md → Deployment). */
    TEMPORAL_ADDRESS: ServiceAddressSchema,
    /**
     * The namespace cogmo's workflows run in. It must exist before boot
     * (`checkTemporal`); its retention is the idempotency window of event
     * fan-out.
     */
    TEMPORAL_NAMESPACE: z.string().min(1).default("cogmo"),
    /** The task queue the in-process worker polls and every workflow starts on. */
    TEMPORAL_TASK_QUEUE: z.string().min(1).default("cogmo"),
    /**
     * TLS and mutual TLS to the frontend (src/temporal/tls.ts). Unset, the
     * connection is plaintext; the TLS files need `TEMPORAL_TLS=true`.
     */
    ...temporalTlsEnvFields,
    TAVILY_API_KEY: z.string().optional(),
    OPENROUTER_API_KEY: z.string().optional(),
    FAL_API_KEY: z.string().optional(),
    USER_TIMEZONE: z.string().default("UTC"),
    /**
     * Where the model catalog refresh fetches LiteLLM's registry, or `off`
     * to resolve limits from the bundled snapshot alone (air-gapped hosts,
     * and the integration and e2e tiers, which must not reach GitHub).
     */
    MODEL_CATALOG_URL: ModelCatalogUrlSchema.default(LITELLM_REGISTRY_URL),
    /**
     * Where the same refresh fetches OpenRouter's model list, which supplies
     * the limits of `openrouter/*` ids, or `off` to refresh LiteLLM's registry
     * alone and leave those ids to its keys and the bundled snapshot. Unread
     * while `MODEL_CATALOG_URL` is `off`.
     */
    MODEL_CATALOG_OPENROUTER_URL: ModelCatalogUrlSchema.default(OPENROUTER_MODELS_URL),
    S3_ENDPOINT: z.string().optional(),
    S3_BUCKET: z.string().default("cogmo-files"),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    S3_REGION: z.string().default("us-east-1"),
    /**
     * When `true` / `1`, both attachments AND workspace files (the
     * agent's `read_file` / `write_file` workspace) are
     * AES-256-GCM-encrypted client-side before upload using a key
     * derived from `COGMO_MASTER_KEY`. The bucket then only sees
     * ciphertext bodies — useful when the bucket is provider-managed
     * (Cloudflare R2, public-cloud S3) and the operator doesn't want
     * the storage provider readable. Reads transparently fall back to
     * plaintext when the 4-byte Cogmo magic prefix is absent, so
     * flipping the flag on a populated bucket Just Works: old objects
     * stay readable, new uploads are encrypted, the bucket converges
     * over time. Object keys (file names) remain plaintext — matches
     * the AWS S3 Encryption Client convention. If you need to keep
     * file names secret, choose non-revealing names. Cost: master-key
     * rotation still requires re-encrypting every existing object, and
     * the bucket loses direct-browser-serve. Off by default. Same
     * `"true" | "1"` semantics as `INNGEST_DEV` — see that comment for
     * why we don't `z.coerce`.
     */
    S3_CLIENT_ENCRYPT: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    SESSION_IDLE_TIMEOUT_MINUTES: z.coerce.number().default(60),
    DEBOUNCE_IDLE_SECONDS: z.coerce.number().default(3),
    DEBOUNCE_MAXWAIT_SECONDS: z.coerce.number().default(30),
    /** Boot refuses any value, naming what replaces it ({@link ResumePolicySchema}). */
    DEBOUNCE_RESUME_POLICY: ResumePolicySchema,
    /**
     * What happens to a chat message that arrives while a turn holds its
     * conversation (design/turn-batching.md → Busy policy). `queue`: the next
     * turn answers it once the open one settles. `interrupt` is reserved for
     * the turn workflow and refused until it ships.
     */
    TURN_BUSY_POLICY: TurnBusyPolicySchema,
    /**
     * Wait (seconds) for a user response on the "Resume previous / Start
     * fresh" boundary prompt before defaulting to fresh. Long enough for a
     * phone tap, short enough that an absent user gets a reply close to the
     * pre-boundary-hold latency. See design/transport/sessions.md.
     */
    BOUNDARY_PROMPT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
    /**
     * Minimum user-turn count on the prior conversation before the boundary
     * prompt fires on rotation. One-shot conversations stay silent so the
     * UX isn't noisy for trivial chats.
     */
    BOUNDARY_PROMPT_MIN_USER_TURNS: z.coerce.number().int().positive().default(3),
    COGMO_MASTER_KEY: z.string().optional(),
    /** Semver set at build time (Dockerfile `ARG VERSION`). `dev` when unset. */
    VERSION: z.string().default("dev"),
    /** Short git SHA that `/health` reports as `releaseId`. No build step sets it; the deployment can. */
    GIT_SHA: z.string().optional(),
    /**
     * Selects which sandbox backend the factory wires up. `local-docker`
     * needs `SANDBOX_RUNTIME` set; `daytona` needs `daytona_api_key`
     * in the encrypted `secrets` table. Default `local-docker` matches
     * the historical opt-in-via-`SANDBOX_RUNTIME` behaviour: leaving
     * `SANDBOX_RUNTIME` unset still disables the sandbox module.
     */
    SANDBOX_BACKEND: z.enum(["local-docker", "daytona"]).default("local-docker"),
    /**
     * OCI runtime for sandbox containers: `runc`, on a rootless Docker daemon
     * (design/sandbox.md → Runtime). Optional — when unset, the sandbox
     * module does not initialize (coding-delegation features fail with a
     * clear error on first use). Only consulted when
     * `SANDBOX_BACKEND=local-docker`.
     */
    SANDBOX_RUNTIME: z.enum(["runc"]).optional(),
    /**
     * Daytona Cloud / self-hosted API base URL. Default = Daytona Cloud
     * (`https://app.daytona.io/api`). Only consulted when
     * `SANDBOX_BACKEND=daytona`.
     */
    DAYTONA_API_URL: z.string().url().optional(),
    /**
     * Daytona organization id. Only needed when the API key is scoped
     * to multiple orgs and the default isn't the right one.
     */
    DAYTONA_ORGANIZATION_ID: z.string().optional(),
    /**
     * Default base image for task containers when a repo has no `.devcontainer/`.
     * Computed from `process.env.VERSION` — see `defaultDevbaseImage`.
     * Override with the env var at deploy time to roll back to a specific build.
     */
    COGMO_DEVBASE_IMAGE: z.string().min(1).default(defaultDevbaseImage()),
    /** Base image for container-tier skill workers. Same model as devbase. */
    COGMO_SKILLS_IMAGE: z.string().min(1).default(defaultSkillsImage()),
    /**
     * Always-warm container worker count. Default `0` — workers exist iff
     * there's an active or recently-active task. Lazy pool init means
     * the pool itself is created on first container invocation; with
     * `min=0` no workers spawn until needed and the pool drops back to
     * zero after `COGMO_SKILLS_POOL_IDLE_SHUTDOWN_MS`. Trade-off:
     * first container invocation per idle period pays a cold start
     * (~1-2 s on Local-Docker, ~30 s warm-snapshot or 60-120 s
     * first-build on Daytona). Set `1` for steady-state ~300 ms
     * interactive latency at the cost of one always-running worker.
     */
    COGMO_SKILLS_POOL_MIN: z.coerce.number().int().nonnegative().default(0),
    /**
     * Idle threshold before warm container workers above `COGMO_SKILLS_POOL_MIN`
     * are torn down. Default 30 minutes matches local-docker's free-worker
     * economics. Daytona deployments should set lower (e.g. `300000` =
     * 5 min) to release the billable sandbox sooner. Sweep cadence is
     * fixed at 60 s — the threshold is the only consumer-tunable knob.
     */
    COGMO_SKILLS_POOL_IDLE_SHUTDOWN_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30 * 60 * 1000),
    /**
     * Docker named volume (LocalDocker backend) / Daytona Volume
     * (Daytona backend) that holds per-lockfile-hash skill virtualenvs.
     * Mounted at `/skill-venvs` on every container worker — a venv
     * populated by one worker is reused by every other worker and
     * survives recycle.
     *
     * Default suits single-tenant single-host deployments. Multi-
     * instance deployments (staging + prod on one host, multiple
     * Cogmos on the same Daytona org) should override per-deployment
     * (`...-staging`, `...-prod`) — otherwise the cache cross-mounts
     * and a compromised skill on either side could pre-stage malicious
     * `<hash>/.ready` entries the other consumes. See
     * `design/skills.md` -> Security posture.
     */
    COGMO_SKILLS_DEPS_VOLUME: z.string().min(1).default("cogmo-skills-deps-cache"),
    /** Host root for git clones registered via `/repo add`. */
    COGMO_REPOS_DIR: z.string().default("/var/lib/cogmo/repos"),
    /** Host root for per-task git worktrees. */
    COGMO_WORKTREES_DIR: z.string().default("/var/lib/cogmo/worktrees"),
    /** Idle TTL after which a task container is reaped. */
    CODING_TASK_IDLE_TTL_MINUTES: z.coerce.number().default(20),
    /** Grace period after a task reaches a terminal status before container teardown. */
    CODING_TASK_GRACE_SECONDS: z.coerce.number().default(120),
    /**
     * Directory holding per-task Docker proxy sockets. Created at boot if
     * missing. Each session created with `dockerSocket` gets
     * `${SANDBOX_PROXY_SOCKET_DIR}/<taskId>-<generation>.sock` (the
     * generation a counter the process keeps) bind-mounted at
     * `/var/run/docker.sock` so child container creation
     * flows through the proxy (label injection, runtime override, deny rules).
     * Defaults under `/var/lib/cogmo/` because that is the only host-state
     * root the shipping image pre-creates and chowns to the runtime user;
     * `/run/<app>/` requires a systemd `RuntimeDirectory=` equivalent that
     * OCI runtimes do not provide, so a `/run/cogmo/...` default would
     * EACCES on non-root deployments. See `boot/checks.ts → checkDirWritable`.
     */
    SANDBOX_PROXY_SOCKET_DIR: z.string().default("/var/lib/cogmo/sockets"),
    /**
     * Host Docker socket the proxy forwards to. Point it at the rootless
     * daemon's socket when that isn't at the default path.
     */
    SANDBOX_HOST_DOCKER_SOCKET: z.string().default("/var/run/docker.sock"),
    /**
     * Lets the Local-Docker sandbox start on a Docker daemon running as root
     * (the task containers' or the proxy's), which it otherwise refuses: a
     * container that escapes such a daemon reaches host root
     * (design/sandbox.md → Runtime). Same `"true" | "1"` semantics as
     * `INNGEST_DEV`.
     */
    SANDBOX_ALLOW_ROOTFUL_DAEMON: z
      .string()
      .optional()
      .transform((v) => v === "true" || v === "1"),
    /**
     * Host root for per-task git-askpass material. Each task gets
     * `${SANDBOX_ASKPASS_DIR}/<task-id>/` provisioned with a helper script,
     * the bot account's PAT, and the SSH signing key — bind-mounted into
     * the task container at `/tmp/cogmo-askpass/`. Wiped on `stopTask`.
     * Default rationale matches `SANDBOX_PROXY_SOCKET_DIR` above.
     */
    SANDBOX_ASKPASS_DIR: z.string().default("/var/lib/cogmo/askpass"),
    /**
     * Host path of the bare git repo backing the skill library. Initialized
     * on first boot via `bootstrapSkillsRepo`; advanced exclusively by the
     * `register` RPC (direct pushes to `main` are rejected by a pre-receive
     * hook). See `design/skills.md` → Skill storage.
     */
    COGMO_SKILLS_PATH: z.string().default("/var/lib/cogmo/skills"),
    /**
     * Maximum MCP tools surfaced to the LLM per turn after profile-glob
     * filtering. Cap exists because LLM tool-selection accuracy degrades
     * past ~30 tools (Cursor empirical data) and prompt-token cost is
     * ~250-400 tokens per tool definition. Native + skill tools are not
     * counted against this budget.
     */
    MCP_TOOL_BUDGET: z.coerce.number().int().positive().default(25),
    /** Per-call timeout for MCP tool dispatch (ms). */
    MCP_CALL_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    /** MCP connection pool: a live connection unused this long is closed. */
    MCP_IDLE_EVICTION_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10 * 60_000),
  },
  createFinalSchema: (shape) => z.object(shape).superRefine(refineTemporalTlsEnv),
  runtimeEnv: resolved,
  emptyStringAsUndefined: true,
});
