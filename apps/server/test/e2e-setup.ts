import { spawn } from "node:child_process";
import type { LLMock } from "@copilotkit/aimock";
import type { StartedTestContainer } from "testcontainers";
import { GenericContainer, Network, Wait } from "testcontainers";
import type { GlobalSetupContext } from "vitest/node";
import * as c from "../dev/containers.js";
import { CASSETTE_CHAT_MODEL, pinOrgProfileToCassetteModel } from "../src/test/cassette-model.js";
import { repoRoot } from "../src/test/repo-root.js";
import { createMock, E2E_CASSETTE } from "./llmock-setup.js";
import { loadRootEnv } from "./load-root-env.js";

loadRootEnv();

/// <reference path="./vitest.d.ts" />

const containers: StartedTestContainer[] = [];
let network: Awaited<ReturnType<InstanceType<typeof Network>["start"]>> | null = null;
let mock: LLMock | null = null;

/** Tag the local build produces, mirrored from the `cogmo-e2e` bake target. */
const E2E_IMAGE_FALLBACK = "cogmo-e2e";

/** Ceiling on the local image build. See `bakeAppImage`. */
const BAKE_TIMEOUT_MS = 20 * 60_000;

/** How long a timed-out bake gets to exit on SIGTERM before SIGKILL. */
const BAKE_KILL_GRACE_MS = 10_000;

/** The app container's Temporal namespace, which the dev server creates at start, and task queue. */
const TEMPORAL_NAMESPACE = "cogmo";
const TEMPORAL_TASK_QUEUE = "cogmo-e2e";
/** The app container's web port: `WEB_PORT`'s default, which the container keeps. */
const WEB_PORT = 9090;

/**
 * Build the app image through the same bake file CI uses, so both tiers build
 * from one definition of what goes into it. `--load` imports the result into
 * the daemon, which is where `GenericContainer` then looks for it.
 *
 * Bake rather than `GenericContainer.fromDockerfile`: testcontainers builds
 * its tar client-side, and to honour a `.dockerignore` whose allowlist
 * re-includes nested paths — which the repo's is — it has to enumerate every
 * file under the context before filtering, `node_modules` and `.git`
 * included. BuildKit does that walk itself, with the ignore rules applied as
 * it goes.
 *
 * stdio is inherited so a cold build (several minutes) shows progress rather
 * than hanging silently behind `globalSetup`.
 */
async function bakeAppImage(): Promise<void> {
  console.log("Baking app image (target cogmo-e2e)...");
  await new Promise<void>((resolve, reject) => {
    const bake = spawn(
      "docker",
      ["buildx", "bake", "--file", "docker-bake.hcl", "--load", "cogmo-e2e"],
      { cwd: repoRoot(), stdio: "inherit" },
    );

    let timedOut = false;
    let escalation: NodeJS.Timeout | undefined;

    // Nothing else bounds this: `globalSetup` has no timeout of its own, and a
    // BuildKit stall or a registry that accepts the connection and then goes
    // quiet leaves the child alive with no output. Without a deadline that is
    // an indefinitely hung `pnpm test:e2e`. Generous enough for a cold build of
    // every stage on a slow link; the point is to fail loudly, not to be tight.
    const deadline = setTimeout(() => {
      timedOut = true;
      bake.kill("SIGTERM");
      // Rejecting here would hand the run back while the child is still alive,
      // and the stall this deadline exists for is exactly when a docker CLI is
      // slow to honour a signal — the process would outlive the test run
      // holding a build slot. Wait for `close` instead, escalating if the
      // grace period passes, so the rejection means the child is gone.
      escalation = setTimeout(() => bake.kill("SIGKILL"), BAKE_KILL_GRACE_MS);
    }, BAKE_TIMEOUT_MS);

    const settle = (finish: () => void) => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      finish();
    };

    bake.on("error", (err) =>
      settle(() =>
        reject(
          new Error(
            `could not run \`docker buildx bake\` — is the docker CLI on PATH? (${err.message})`,
          ),
        ),
      ),
    );
    bake.on("close", (code, signal) =>
      settle(() => {
        if (timedOut) {
          reject(new Error(`\`docker buildx bake cogmo-e2e\` exceeded ${BAKE_TIMEOUT_MS}ms`));
        } else if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(`\`docker buildx bake cogmo-e2e\` failed (code ${code}, signal ${signal})`),
          );
        }
      }),
    );
  });
}

export async function setup({ provide }: GlobalSetupContext) {
  network = await new Network().start();

  mock = createMock(E2E_CASSETTE, undefined).mock;
  await mock.start();
  // Must precede every container below — see `exposeHostPort`.
  const llmockBase = await c.exposeHostPort(mock.port);
  console.log(`llmock at ${mock.url}, reachable from containers at ${llmockBase}`);

  console.log("Starting containers...");
  const [pg, _rd, inn, rfs, tmp] = await Promise.all([
    c.postgres(network).start(),
    c.redis(network).start(),
    c.inngest(network).start(),
    c.rustfs(network).start(),
    c.temporal([TEMPORAL_NAMESPACE]).withNetwork(network).withNetworkAliases("temporal").start(),
  ]);
  containers.push(pg, _rd, inn, rfs, tmp);

  // Slim Hindsight
  const llmockUrl = `${llmockBase}/v1`;
  const hindsightContainer = await c
    .hindsightSlim(network, {
      llmBaseUrl: llmockUrl,
      llmApiKey: process.env.OPENAI_API_KEY ?? "test-key",
      llmModel: "gpt-4o-mini",
      embeddingsBaseUrl: llmockUrl,
      embeddingsApiKey: process.env.OPENAI_API_KEY ?? "test-key",
      embeddingsModel: "text-embedding-3-small",
    })
    .start();
  containers.push(hindsightContainer);

  const { hindsightUrl, s3Endpoint, ...urls } = c.getUrls({
    postgres: pg,
    inngest: inn,
    hindsight: hindsightContainer,
    rustfs: rfs,
  });
  if (!hindsightUrl) throw new Error("hindsight is required for e2e");
  if (!s3Endpoint) throw new Error("rustfs is required for e2e");

  await c.ensureFilesBucket(s3Endpoint);

  // CI bakes the image and passes the tag; a local run bakes it here.
  // `E2E_IMAGE_FALLBACK` mirrors the `cogmo-e2e` bake target's tag —
  // docker-bake.integration.test.ts holds the two together.
  const imageName = process.env.E2E_IMAGE ?? E2E_IMAGE_FALLBACK;
  if (process.env.E2E_IMAGE === undefined) {
    await bakeAppImage();
  } else {
    console.log(`Using pre-built image: ${imageName}`);
  }
  const appImage = new GenericContainer(imageName);

  // Same DB URL is used by both the seed container and the long-running app container,
  // both reaching Postgres via the testcontainers network alias.
  const inNetworkDatabaseUrl = "postgresql://cogmo@postgres:5432/cogmo";

  console.log("Running seed...");
  const seedContainer = await appImage
    .withNetwork(network)
    .withCommand(["seed"])
    .withEnvironment({ DATABASE_URL: inNetworkDatabaseUrl, TEMPORAL_ADDRESS: "temporal:7233" })
    .withWaitStrategy(Wait.forLogMessage(/seed complete/i))
    .withStartupTimeout(60_000)
    .start();
  await seedContainer.stop();
  console.log("Seed complete.");

  // Seed an LLM provider into the DB so bootstrap() can resolve it.
  // Uses the same Drizzle handle the app does — schema-typed inserts
  // keep this aligned with column renames + JSONB schema validation,
  // and remove a class of foot-guns (postgres-js raw `${jsValue}`
  // against typed columns) flagged by the project's code-style rules.
  const { generateMasterKey, parseMasterKey, deriveMasterKey, encrypt, toBase64 } = await import(
    "../src/secrets/encryption.js"
  );
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const dbSchema = await import("../src/db/schemas.js");
  const { users, llmProviders, modelProviders } = dbSchema;
  const { secrets } = await import("../src/secrets/store/schema.js");

  const masterKey = generateMasterKey();
  const encKey = deriveMasterKey(parseMasterKey(masterKey), "cogmo/secrets-at-rest/v1");
  const apiKey = process.env.ANTHROPIC_API_KEY ?? "test-key";
  const { ciphertext, nonce } = encrypt(encKey, apiKey);

  const postgres = (await import("postgres")).default;
  const sql = postgres(urls.databaseUrl);
  const db = drizzle({ client: sql, schema: dbSchema });

  const userRows = await db.select({ id: users.id }).from(users).limit(1);
  const defaultUserId = userRows[0]?.id;
  if (!defaultUserId) throw new Error("Default user not found after seed");

  // Insert encrypted secret + provider + model routing inside one transaction so a
  // partial e2e seed can't leave orphaned rows (project rule: all DB ops transactional).
  await db.transaction(async (tx) => {
    const [secret] = await tx
      .insert(secrets)
      .values({
        name: "llm_provider:anthropic",
        ciphertext: toBase64(ciphertext),
        nonce: toBase64(nonce),
        description: "E2e test key",
      })
      .returning({ id: secrets.id });
    if (!secret) throw new Error("Secret insert returned no row");

    const [provider] = await tx
      .insert(llmProviders)
      .values({
        name: "anthropic",
        type: "anthropic",
        baseUrl: llmockBase,
        secretId: secret.id,
        attrs: {},
      })
      .returning({ id: llmProviders.id });
    if (!provider) throw new Error("Provider insert returned no row");

    // Route the cassette's model, so the app container's turns replay
    // against the recorded fixtures.
    await pinOrgProfileToCassetteModel(tx);

    await tx.insert(modelProviders).values({
      model: CASSETTE_CHAT_MODEL,
      providerId: provider.id,
      position: 0,
      userSelectable: true,
    });
  });
  await sql.end();

  console.log("Starting app container (connect mode)...");
  const appContainer = await appImage
    .withNetwork(network)
    .withCommand(["serve"])
    // The web port, where the Direct routes answer.
    .withExposedPorts(WEB_PORT)
    .withEnvironment({
      DATABASE_URL: inNetworkDatabaseUrl,
      COGMO_MASTER_KEY: masterKey,
      INNGEST_BASE_URL: "http://inngest:8288",
      INNGEST_CONNECT_GATEWAY_URL: "ws://inngest:8289/v0/connect",
      HINDSIGHT_URL: "http://hindsight:8888",
      HINDSIGHT_API_KEY: c.HINDSIGHT_TEST_API_KEY,
      S3_ENDPOINT: "http://rustfs:9000",
      S3_ACCESS_KEY: c.S3_TEST_ACCESS_KEY,
      S3_SECRET_KEY: c.S3_TEST_SECRET_KEY,
      S3_BUCKET: "cogmo-files",
      TEMPORAL_ADDRESS: "temporal:7233",
      TEMPORAL_NAMESPACE,
      TEMPORAL_TASK_QUEUE,
      INNGEST_DEV: "true",
      DEBOUNCE_IDLE_SECONDS: "0",
      DEBOUNCE_MAXWAIT_SECONDS: "0",
      LOG_LEVEL: "info",
      // COGMO_SKILLS_PATH falls back to its production default
      // (/var/lib/cogmo/skills) — the Dockerfile pre-creates that dir with
      // `nonroot` ownership so bootstrap can `git init --bare` into it.
      // Override only if the e2e suite needs a different mount.
      // Surface transient container/network blips as hard failures
      // instead of letting withRetry mask them. See src/util/with-retry.ts.
      RETRY_DISABLED: "true",
      // No fetch from GitHub on the dev server's cron tick.
      MODEL_CATALOG_URL: "off",
    })
    // The worker starts before Inngest connects; both lines mean a serving app.
    .withWaitStrategy(
      Wait.forAll([
        Wait.forLogMessage(/temporal worker running/),
        Wait.forLogMessage(/inngest connected/i),
      ]),
    )
    .withStartupTimeout(60_000)
    .start();
  containers.push(appContainer);
  console.log("App container ready.");

  provide("e2eDatabaseUrl", urls.databaseUrl);
  provide("inngestBaseUrl", urls.inngestBaseUrl);
  provide("inngestEventKey", "test");
  provide("hindsightUrl", hindsightUrl);
  provide("hindsightApiKey", c.HINDSIGHT_TEST_API_KEY);
  provide("e2eDefaultUserId", defaultUserId);
  provide("e2eTemporal", {
    address: `${tmp.getHost()}:${tmp.getMappedPort(7233)}`,
    namespace: TEMPORAL_NAMESPACE,
    taskQueue: TEMPORAL_TASK_QUEUE,
  });
  // Exposed so tests can `docker exec` into the app container. There's no
  // way to pass the testcontainers handle itself through `provide` (not
  // JSON), so we hand back the raw ID and tests use the host docker CLI.
  provide("appContainerId", appContainer.getId());
  provide("e2eWebUrl", `http://${appContainer.getHost()}:${appContainer.getMappedPort(WEB_PORT)}`);

  console.log(`E2E environment ready — ${JSON.stringify({ ...urls, hindsightUrl })}`);
}

export async function teardown() {
  // Containers before llmock, and llmock only if they all stopped: a forwarded
  // call to a stopped llmock crashes teardown. See `integration-setup.ts`.
  console.log("Stopping containers...");
  let failedStops = 0;
  for (const container of containers.reverse()) {
    // Guarded for the same reason as the network removal below: a container
    // already reaped answers 404/409, and an exception here escapes teardown,
    // reddening a green suite and skipping the rest of the cleanup.
    await container.stop().catch((err) => {
      failedStops += 1;
      console.warn("teardown: stopping a test container failed", err);
    });
  }
  if (network) await c.stopNetwork(network);
  if (mock && failedStops === 0) await mock.stop();
  // Counted, because the line below is the only summary of this pass and
  // an unconditional success message would report a clean teardown over
  // the top of containers that are still running. Those keep whatever
  // networks they hold, so `stopNetwork` force-detaching them is the
  // intended outcome rather than collateral — a stray container costs
  // less than a network that cannot be removed.
  console.log(
    failedStops === 0
      ? "Containers stopped."
      : `Containers stopped, except ${failedStops} that would not stop — see the warnings above.`,
  );
}
