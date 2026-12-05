#!/usr/bin/env tsx
/**
 * Start dev infrastructure + backend + web UI in one command.
 *
 * Usage:
 *   pnpm dev              — start infra, seed, then spawn the backend AND the
 *                           Vite dev server for the web UI
 *   pnpm dev:infra        — start infra only (print env vars, no backend/web)
 *
 * The web UI is the Vite dev server (apps/web) proxying /rpc + /api to the
 * backend on :9090 (see apps/web/vite.config.ts), so the browser sees one
 * origin — the session cookie and `Sec-Fetch-Site: same-origin` survive, which
 * the CSRF gate requires. The dev cookie is unprefixed (WEB_INSECURE_COOKIES)
 * so it's accepted on plain http://localhost. The one exception is the chat SSE
 * stream: the Vite proxy can't hold a long-lived SSE open, so the SPA's
 * EventSource hits the backend directly (VITE_SSE_BASE_URL) and the backend
 * answers that origin with credentialed CORS (WEB_DEV_ALLOW_ORIGIN).
 *
 * Containers use withReuse() — they survive across restarts.
 * First run pulls images + applies migrations. Subsequent runs reuse existing containers.
 * Ctrl+C stops the backend + web; containers keep running (reuse). Use `docker stop` to kill them.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Network } from "testcontainers";
import * as c from "../dev/containers.js";
import { generateMasterKey } from "../src/secrets/encryption.js";
import { deriveWebLoginToken } from "../src/web/auth/login-token.js";

/**
 * Project-local scratch root for `pnpm dev`. Holds skills repo, cloned
 * repos, worktrees, sockets, askpass material — anything `env.ts` would
 * default to `/var/lib/cogmo/...` in production.
 *
 * In-repo (gitignored) follows the same convention as `node_modules`,
 * `.next`, `.turbo`, `target/`, `.gradle/` — dev artifacts owned by the
 * checkout, scoped per clone, wiped by `git clean -fdx`.
 */
const DEV_ROOT = ".dev";

/** The namespace the Temporal dev server creates at start; `env.ts`'s default. */
const TEMPORAL_NAMESPACE = "cogmo";

async function main() {
  const infraOnly = process.argv.includes("--only");
  const network = await new Network().start();

  console.log("Starting dev infrastructure...\n");

  function startWithProgress<T>(name: string, factory: () => Promise<T>): Promise<T> {
    console.log(`  ${name} starting...`);
    return factory().then((ct) => {
      console.log(`  ${name} ready`);
      return ct;
    });
  }

  const [pg, _rd, inn, rfs, tmp] = await Promise.all([
    startWithProgress("Postgres", () => c.postgres(network).withReuse().start()),
    startWithProgress("Redis", () => c.redis(network).withReuse().start()),
    startWithProgress("Inngest", () => c.inngest(network).withReuse().start()),
    startWithProgress("RustFS", () => c.rustfs(network).withReuse().start()),
    // The dev server keeps its state in memory: recreating the container drops it.
    startWithProgress("Temporal", () => c.temporal([TEMPORAL_NAMESPACE]).withReuse().start()),
  ]);

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("Error: ANTHROPIC_API_KEY not set. Hindsight needs it for LLM extraction.");
    process.exit(1);
  }

  const hindsightContainer = await startWithProgress("Hindsight", () =>
    c.hindsight(network, { apiKey }).withReuse().start(),
  );

  // Build env vars
  const databaseUrl = `postgresql://cogmo@${pg.getHost()}:${pg.getMappedPort(5432)}/cogmo`;
  const inngestBaseUrl = `http://${inn.getHost()}:${inn.getMappedPort(8288)}`;
  // Inngest dev server exposes the connect WebSocket gateway on a separate
  // port (8289). The Inngest SDK's `connect()` reads this env var; without
  // it the SDK falls back to a default that doesn't match the local
  // container, manifesting as "Reconnecting after failure" in a loop.
  const inngestConnectGatewayUrl = `ws://${inn.getHost()}:${inn.getMappedPort(8289)}/v0/connect`;
  const hindsightUrl = `http://${hindsightContainer.getHost()}:${hindsightContainer.getMappedPort(8888)}`;
  const s3Endpoint = `http://${rfs.getHost()}:${rfs.getMappedPort(9000)}`;
  const temporalAddress = `${tmp.getHost()}:${tmp.getMappedPort(7233)}`;
  await c.ensureFilesBucket(s3Endpoint);

  // Override the prod-flavoured `/var/lib/cogmo/...` defaults from
  // `env.ts` with project-local scratch paths under `.dev/` so `pnpm dev`
  // runs without sudo. Anything the developer pre-exports wins
  // (`process.env.X` spread last).
  mkdirSync(DEV_ROOT, { recursive: true });

  // Auto-generate and persist a master key on first run so devs don't have
  // to run `cogmo gen-key` + edit `.env` manually. Stored under .dev/ so it
  // shares the gitignored scratch lifecycle.
  const masterKeyPath = join(DEV_ROOT, "master-key");
  let masterKey = process.env.COGMO_MASTER_KEY;
  if (!masterKey) {
    if (existsSync(masterKeyPath)) {
      masterKey = readFileSync(masterKeyPath, "utf8").trim();
    } else {
      masterKey = generateMasterKey();
      writeFileSync(masterKeyPath, masterKey, { mode: 0o600 });
      console.log(`Generated dev master key at ${masterKeyPath}`);
    }
  }

  // Run seed (applies migrations + creates default data, idempotent)
  console.log("\nRunning seed...");
  const { execSync } = await import("node:child_process");
  const seedEnv = {
    NODE_ENV: "development",
    ...process.env,
    DATABASE_URL: databaseUrl,
    COGMO_MASTER_KEY: masterKey,
    TEMPORAL_ADDRESS: temporalAddress,
  };
  execSync("tsx src/main.ts seed", { stdio: "inherit", env: seedEnv });
  console.log("Seed complete.\n");

  // Allow-list the env so a stray `COGMO_TELEGRAM_BOT_TOKEN` / `_TAVILY_*`
  // / `_GITHUB_*` in the dev's shell doesn't drag the wizard into
  // configuring those channels too.
  console.log("Configuring LLM provider...");
  execSync("tsx src/main.ts setup --non-interactive", {
    stdio: "inherit",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: "development",
      DATABASE_URL: databaseUrl,
      COGMO_MASTER_KEY: masterKey,
      COGMO_LLM_PROVIDER_TYPE: "anthropic",
      COGMO_LLM_API_KEY: apiKey,
      // `env.ts` validates the whole schema eagerly on import, so even the
      // setup command (which doesn't talk to either) needs these infra URLs.
      HINDSIGHT_URL: hindsightUrl,
      HINDSIGHT_API_KEY: c.HINDSIGHT_TEST_API_KEY,
      INNGEST_BASE_URL: inngestBaseUrl,
      TEMPORAL_ADDRESS: temporalAddress,
    },
  });
  console.log("Setup complete.\n");

  const envVars = {
    NODE_ENV: "development",
    // Unprefixed dev cookie so the session survives on plain http://localhost
    // through the Vite proxy (Chrome/Safari reject `__Host-`+`Secure` there).
    // A dev fronting the backend with local TLS can pre-export to override.
    WEB_INSECURE_COOKIES: "1",
    // Let the Vite dev server's cross-origin SSE stream through: its EventSource
    // hits the backend directly (the proxy can't keep an SSE open), so the API
    // must answer this origin with credentialed CORS. Pairs with the web child's
    // VITE_SSE_BASE_URL below.
    WEB_DEV_ALLOW_ORIGIN: "http://localhost:5173",
    COGMO_SKILLS_PATH: join(DEV_ROOT, "skills"),
    COGMO_REPOS_DIR: join(DEV_ROOT, "repos"),
    COGMO_WORKTREES_DIR: join(DEV_ROOT, "worktrees"),
    SANDBOX_PROXY_SOCKET_DIR: join(DEV_ROOT, "sockets"),
    SANDBOX_ASKPASS_DIR: join(DEV_ROOT, "askpass"),
    ...process.env,
    COGMO_MASTER_KEY: masterKey,
    DATABASE_URL: databaseUrl,
    INNGEST_BASE_URL: inngestBaseUrl,
    INNGEST_CONNECT_GATEWAY_URL: inngestConnectGatewayUrl,
    // Dev mode — connect to the local Inngest dev server without a signing key.
    INNGEST_DEV: "true",
    HINDSIGHT_URL: hindsightUrl,
    HINDSIGHT_API_KEY: c.HINDSIGHT_TEST_API_KEY,
    TEMPORAL_ADDRESS: temporalAddress,
    TEMPORAL_NAMESPACE,
    // Override any real-S3 config from the shell/.env — dev is self-contained on RustFS.
    S3_ENDPOINT: s3Endpoint,
    S3_ACCESS_KEY: c.S3_TEST_ACCESS_KEY,
    S3_SECRET_KEY: c.S3_TEST_SECRET_KEY,
    S3_BUCKET: "cogmo-files",
    S3_REGION: "us-east-1",
  };

  // Write the resolved infra URLs to a sidecar env file so other dev tools
  // (e.g. `pnpm console`, ad-hoc `tsx --env-file=.dev/env scripts/foo.ts`)
  // can pick them up via Node's `--env-file-if-exists=.dev/env`. Filtered
  // to the truly-dynamic vars — paths are project-local and don't need
  // exporting; secrets like COGMO_MASTER_KEY stay in `.dev/master-key`.
  // Includes the Hindsight key: no Hindsight call works without it.
  const sidecarKeys = [
    "DATABASE_URL",
    "INNGEST_BASE_URL",
    "INNGEST_CONNECT_GATEWAY_URL",
    "HINDSIGHT_URL",
    "HINDSIGHT_API_KEY",
    "TEMPORAL_ADDRESS",
    "TEMPORAL_NAMESPACE",
  ];
  const sidecar = sidecarKeys.map((k) => `${k}=${envVars[k as keyof typeof envVars]}`).join("\n");
  writeFileSync(join(DEV_ROOT, "env"), `${sidecar}\n`);

  if (infraOnly) {
    console.log("--- Environment variables ---\n");
    for (const [k, v] of Object.entries(envVars)) {
      console.log(`${k}=${v}`);
    }
    console.log("\nInfra ready. Containers will keep running (reuse enabled).");
    return;
  }

  // Spawn the backend with infra env vars injected. `src/main.ts` is the
  // actual entrypoint (it calls bootstrap() and starts the web server);
  // `src/index.ts` only exports bootstrap() and never executes anything at
  // module load.
  console.log("Running backend (tsx watch src/main.ts serve)...");
  const app = spawn("tsx", ["watch", "src/main.ts", "serve"], {
    stdio: "inherit",
    env: { ...process.env, ...envVars },
  });

  // Spawn the Vite dev server for the web UI. It serves apps/web and proxies
  // /rpc + /api to the backend on :9090. The proxy fails until the backend
  // finishes booting — that's fine, it retries per request; load the page once
  // the backend logs ready. The only env vite needs is VITE_SSE_BASE_URL (set
  // below) so the chat EventSource reaches the backend directly; the infra/secret
  // vars stay backend-only.
  //
  // Ctrl+C signals the whole foreground process group, so vite (a pnpm
  // grandchild) dies directly. On the programmatic shutdown() path below,
  // killing the pnpm wrapper may not forward to that grandchild — so a crash
  // of the *other* child can leave :5173 occupied until the orphan is reaped.
  console.log("Running web UI (vite, apps/web)...\n");
  const web = spawn("pnpm", ["--filter", "web", "dev"], {
    stdio: "inherit",
    // Point the SPA's chat EventSource straight at the backend — the Vite proxy
    // can't hold a long-lived SSE open. Empty in prod (same-origin, no bypass).
    env: { ...process.env, VITE_SSE_BASE_URL: "http://localhost:9090" },
  });

  const children = [app, web];

  // Banner with the login token (derived from the master key, stable across
  // runs) + the Vite URL. Scrolls past as boot logs flow; the token doesn't
  // change, so a dev only needs it once.
  const rule = "─".repeat(64);
  console.log(
    [
      "",
      rule,
      "  Web UI:      http://localhost:5173  (Vite dev server)",
      `  Login token: ${deriveWebLoginToken(masterKey)}`,
      "  Paste the token into the web UI login to mint a session cookie.",
      rule,
      "",
    ].join("\n"),
  );

  let exiting = false;
  function shutdown(code: number): void {
    if (exiting) return;
    exiting = true;
    // SIGTERM both and exit without awaiting — the children reparent and clean
    // up on their own; containers stay up (reuse).
    for (const ch of children) ch.kill("SIGTERM");
    console.log(`\nDev processes stopped (code ${code}). Containers still running (reuse).`);
    process.exit(code);
  }

  // A failed spawn (tsx/pnpm not on PATH, OS exec error) emits 'error', not
  // 'exit' — without a handler that's an unhandled crash that orphans the
  // sibling. Handle both events: surface the failure and tear the other down.
  app.on("error", (err) => {
    console.error("Failed to start backend (tsx):", err);
    shutdown(1);
  });
  web.on("error", (err) => {
    console.error("Failed to start web UI (vite):", err);
    shutdown(1);
  });
  app.on("exit", (code) => shutdown(code ?? 0));
  web.on("exit", (code) => shutdown(code ?? 0));

  // Forward Ctrl+C / termination to both children.
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      for (const ch of children) ch.kill(sig);
    });
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
