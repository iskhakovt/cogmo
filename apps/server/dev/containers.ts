/**
 * Shared testcontainers factories — used by both e2e test setup and dev-infra script.
 *
 * Each factory returns a configured (but not started) container.
 * The caller starts them in the right order and manages lifecycle.
 */

import { GenericContainer, type StartedNetwork, TestContainers, Wait } from "testcontainers";

/**
 * Publish a host port to every container created afterwards, and return the
 * base URL they reach it on.
 *
 * Not `--add-host host.docker.internal:host-gateway`: under rootless Docker that
 * gateway sits inside RootlessKit's namespace, not on the host. The sshd sidecar
 * tunnels instead, so no host address is involved and loopback-bound listeners
 * work too.
 *
 * Call before creating any container that needs the port — the mapping is
 * injected at create time, and one created too early silently gets none. The
 * check is per-process, so worker-fork containers get none either. Sidecar image
 * is pinned in `vitest.config.ts`. Teardown does not stop the forwarder — cleanup
 * is Ryuk's, and it has been seen to outlive a run even with Ryuk enabled.
 */
export async function exposeHostPort(port: number): Promise<string> {
  await TestContainers.exposeHostPorts(port);
  return `http://host.testcontainers.internal:${port}`;
}

/**
 * Remove a test network, detaching whatever is still attached to it first.
 *
 * Docker refuses to remove a network that still has endpoints, and the 403
 * surfaces from `globalSetup`'s teardown — where a throw is indistinguishable
 * from a failing suite in the job's exit code, so a fully green run reports
 * red. A tier stops the containers it tracks, but attachments outlasting that
 * pass have been observed (three of them, on one local run), and this detaches
 * whatever is there rather than naming a culprit: the set is not currently
 * identified, so a fix keyed to one kind of container would be a guess.
 *
 * Note it is *not* the Testcontainers port forwarder, despite the shape of the
 * coincidence. That container is created without `withNetwork`, and
 * `connectContainerToPortForwarder` joins our containers to *its* network, not
 * the reverse — so it never holds a user-defined network open.
 *
 * Disconnect rather than stop: whatever is attached may belong to a
 * concurrently-running tier, and the only claim being made here is that it has
 * no business holding this network open.
 *
 * Cleanup is best-effort to the end, removal included — see the warning there
 * for what a failure costs.
 */
export async function stopNetwork(network: StartedNetwork): Promise<void> {
  const { default: Docker } = await import("dockerode");
  const handle = new Docker().getNetwork(network.getId());
  let attached: string[] = [];
  try {
    const inspected = await handle.inspect();
    attached = Object.entries(inspected.Containers ?? {}).map(
      ([id, c]) => `${c.Name ?? "?"}(${id.slice(0, 12)})`,
    );
    for (const containerId of Object.keys(inspected.Containers ?? {})) {
      await handle.disconnect({ Container: containerId, Force: true }).catch(() => {});
    }
  } catch {
    // Network already gone, or the daemon will not describe it. Fall through:
    // the removal below is guarded too, so there is nothing to decide here.
  }
  await network.stop().catch((err) => {
    // Deliberately not rethrown: teardown must not redden a green suite. The
    // cost is that a recurrence is a warning rather than a failure, and the
    // network leaks — on a long-lived dev box enough of those exhaust Docker's
    // address pool and later runs fail at `new Network().start()`. So log what
    // was attached: that list is the thing needed to identify the holder, and
    // it is not recoverable after the fact.
    console.warn(
      `stopNetwork: removing the test network failed; endpoints seen before the disconnect pass: ${
        attached.length > 0 ? attached.join(", ") : "(none)"
      }`,
      err,
    );
  });
}

export function postgres(network: StartedNetwork) {
  return new GenericContainer("mirror.gcr.io/pgvector/pgvector:pg18")
    .withNetwork(network)
    .withNetworkAliases("postgres")
    .withExposedPorts(5432)
    .withEnvironment({
      POSTGRES_USER: "cogmo",
      POSTGRES_DB: "cogmo",
      POSTGRES_HOST_AUTH_METHOD: "trust",
    })
    .withCopyFilesToContainer([
      { source: "./scripts/init-db.sql", target: "/docker-entrypoint-initdb.d/init.sql" },
    ])
    .withWaitStrategy(Wait.forSuccessfulCommand("pg_isready -U cogmo"))
    .withStartupTimeout(60_000);
}

export function redis(network: StartedNetwork) {
  return new GenericContainer("mirror.gcr.io/library/redis:8-alpine")
    .withNetwork(network)
    .withNetworkAliases("redis")
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forSuccessfulCommand("redis-cli ping"))
    .withStartupTimeout(30_000);
}

const INNGEST_IMAGE = "mirror.gcr.io/inngest/inngest:v1.53.0";

/** `appUrl` pointing at the host must come from `exposeHostPort()` — there is no
 * `host.docker.internal` mapping on these containers. */
export function inngest(network: StartedNetwork, opts?: { appUrl?: string }) {
  const cmd = ["inngest", "dev", "--host", "0.0.0.0", "--port", "8288", "--no-discovery"];
  if (opts?.appUrl) {
    cmd.push("-u", opts.appUrl);
  }
  return new GenericContainer(INNGEST_IMAGE)
    .withNetwork(network)
    .withNetworkAliases("inngest")
    .withExposedPorts(8288, 8289)
    .withCommand(cmd)
    .withWaitStrategy(Wait.forHttp("/health", 8288))
    .withStartupTimeout(60_000);
}

/**
 * `inngest start` — keyed, in-memory state, no UI: the production shape, where
 * `inngest()` is the unauthenticated dev server.
 */
export function inngestKeyed(opts: { eventKey: string; signingKey: string }) {
  return new GenericContainer(INNGEST_IMAGE)
    .withExposedPorts(8288)
    .withCommand([
      "inngest",
      "start",
      "--no-ui",
      "--event-key",
      opts.eventKey,
      "--signing-key",
      opts.signingKey,
    ])
    .withWaitStrategy(Wait.forHttp("/health", 8288))
    .withStartupTimeout(60_000);
}

/** Temporal CLI's dev server: server 1.32.2, in-memory persistence. */
const TEMPORAL_IMAGE = "mirror.gcr.io/temporalio/temporal:1.10.1";

/** The Temporal dev server, with `namespaces` created at start. Its frontend is gRPC on 7233. */
export function temporal(namespaces: ReadonlyArray<string>) {
  return new GenericContainer(TEMPORAL_IMAGE)
    .withExposedPorts(7233)
    .withCommand([
      "server",
      "start-dev",
      "--ip",
      "0.0.0.0",
      "--headless",
      "--log-level",
      "warn",
      ...namespaces.flatMap((namespace) => ["--namespace", namespace]),
    ])
    .withWaitStrategy(Wait.forLogMessage(/Temporal Server:/))
    .withStartupTimeout(60_000);
}

/**
 * Gitea git server. `INSTALL_LOCK` skips the web installer; SQLite and the
 * default paths under `/data/gitea/` keep it single-container. Pulled from
 * Gitea's own registry, off the Docker Hub rate-limit budget.
 */
export function gitea() {
  return new GenericContainer("docker.gitea.com/gitea:28.4.0")
    .withExposedPorts(3000)
    .withEnvironment({ GITEA__security__INSTALL_LOCK: "true" })
    .withWaitStrategy(Wait.forHttp("/api/v1/version", 3000))
    .withStartupTimeout(180_000);
}

/** Bearer token dev and test Hindsight containers enforce. */
export const HINDSIGHT_TEST_API_KEY = "cogmo-test-hindsight-key";

/** Server env that makes Hindsight reject any request not carrying `apiKey`. */
function hindsightAuthEnv(apiKey: string): Record<string, string> {
  return {
    HINDSIGHT_API_TENANT_EXTENSION: "hindsight_api.extensions.builtin.tenant:ApiKeyTenantExtension",
    HINDSIGHT_API_TENANT_API_KEY: apiKey,
  };
}

/** Root credentials dev and test RustFS containers enforce. */
export const S3_TEST_ACCESS_KEY = "cogmo-test-s3-access";
export const S3_TEST_SECRET_KEY = "cogmo-test-s3-secret";

/** S3-compatible object store. Serves `/data`, the image's default volume. */
export function rustfs(network: StartedNetwork) {
  return new GenericContainer(
    "mirror.gcr.io/rustfs/rustfs:1.0.6@sha256:ee717072290bec9b11abfc0365f8310b00df1cd9b3639943edae47bdef05044a",
  )
    .withNetwork(network)
    .withNetworkAliases("rustfs")
    .withExposedPorts(9000)
    .withEnvironment({
      RUSTFS_ACCESS_KEY: S3_TEST_ACCESS_KEY,
      RUSTFS_SECRET_KEY: S3_TEST_SECRET_KEY,
    })
    .withWaitStrategy(Wait.forHttp("/health/ready", 9000))
    .withStartupTimeout(30_000);
}

/**
 * Create the files bucket in RustFS. Idempotent — a reused container (dev's
 * `withReuse`) already has it, so BucketAlreadyOwnedByYou / BucketAlreadyExists
 * is swallowed; any other failure propagates.
 */
export async function ensureFilesBucket(s3Endpoint: string): Promise<void> {
  const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
  const s3 = new S3Client({
    endpoint: s3Endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: S3_TEST_ACCESS_KEY, secretAccessKey: S3_TEST_SECRET_KEY },
  });
  try {
    await s3.send(new CreateBucketCommand({ Bucket: "cogmo-files" }));
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
  } finally {
    s3.destroy();
  }
}

export function hindsight(
  network: StartedNetwork,
  opts: {
    apiKey: string;
    /** A host address here must come from `exposeHostPort()`. */
    baseUrl?: string;
  },
) {
  const env: Record<string, string> = {
    HINDSIGHT_API_LLM_PROVIDER: "anthropic",
    HINDSIGHT_API_LLM_API_KEY: opts.apiKey,
    ...hindsightAuthEnv(HINDSIGHT_TEST_API_KEY),
  };
  if (opts.baseUrl) env.HINDSIGHT_API_LLM_BASE_URL = opts.baseUrl;

  // API-only image — same runtime as the full `hindsight` image but without
  // the Control Plane web UI (which Cogmo never talks to). Pinned within
  // `cogmo.hindsightCompat`: a floating `latest` drifts past the range and
  // trips the boot version check.
  return new GenericContainer("ghcr.io/vectorize-io/hindsight-api:1.3.0")
    .withNetwork(network)
    .withNetworkAliases("hindsight")
    .withExposedPorts(8888)
    .withEnvironment(env)
    .withWaitStrategy(Wait.forHttp("/health", 8888))
    .withStartupTimeout(300_000);
}

/**
 * Slim Hindsight — API-only, no local ML models, external LLM + embeddings.
 * ~400MB image, ~5s startup. No Control Plane UI (Cogmo doesn't use it).
 *
 * Reranking defaults to `rrf` — the RRF-fused retrieval order with no
 * cross-encoder, so no model, no network call, no API key, and an ordering that
 * depends only on the recorded fixtures. That is what every test caller wants.
 * `openrouter` is the escape hatch for checking a production-shaped reranker by
 * hand; it makes live calls, so nothing hermetic may pass it.
 * See design/memory.md → Reranking.
 */
export function hindsightSlim(
  network: StartedNetwork,
  opts: {
    llmProvider?: "openai" | "anthropic";
    llmBaseUrl: string;
    llmApiKey: string;
    llmModel: string;
    embeddingsBaseUrl: string;
    embeddingsApiKey: string;
    embeddingsModel: string;
    rerankerProvider?: "rrf" | "openrouter";
    rerankerApiKey?: string;
    rerankerModel?: string;
    rerankerBaseUrl?: string;
  },
) {
  const llmProvider = opts.llmProvider ?? "openai";
  const rerankerProvider = opts.rerankerProvider ?? "rrf";

  const env: Record<string, string> = {
    HINDSIGHT_API_LLM_PROVIDER: llmProvider,
    HINDSIGHT_API_LLM_BASE_URL: opts.llmBaseUrl,
    HINDSIGHT_API_LLM_API_KEY: opts.llmApiKey,
    HINDSIGHT_API_LLM_MODEL: opts.llmModel,
    HINDSIGHT_API_EMBEDDINGS_PROVIDER: "openai",
    HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL: opts.embeddingsBaseUrl,
    HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY: opts.embeddingsApiKey,
    HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL: opts.embeddingsModel,
    // One text per embeddings request. Hindsight coalesces a retain's
    // concurrent embedding calls into shared requests by event-loop timing,
    // so which texts share a request, and in what order, varies from run to
    // run. llmock keys a request on its space-joined texts up to the first
    // " | " (`requestTransform` in test/llmock-setup.ts), so a shared request's
    // key depends on that grouping. With one text per request, the key is that
    // fact's own text.
    HINDSIGHT_API_EMBEDDINGS_OPENAI_BATCH_SIZE: "1",
    HINDSIGHT_API_RERANKER_PROVIDER: rerankerProvider,
    HINDSIGHT_API_SKIP_LLM_VERIFICATION: "true",
    ...hindsightAuthEnv(HINDSIGHT_TEST_API_KEY),
  };

  if (rerankerProvider === "openrouter") {
    if (opts.rerankerApiKey) env.HINDSIGHT_API_RERANKER_OPENROUTER_API_KEY = opts.rerankerApiKey;
    if (opts.rerankerModel) env.HINDSIGHT_API_RERANKER_OPENROUTER_MODEL = opts.rerankerModel;
    if (opts.rerankerBaseUrl) env.HINDSIGHT_API_RERANKER_OPENROUTER_BASE_URL = opts.rerankerBaseUrl;
  }

  // Pin version — floating `latest-slim` breaks llmock fixtures when Hindsight
  // changes its LLM request format. Re-record the `hindsight/` cassette when a
  // bump changes those requests.
  return new GenericContainer("ghcr.io/vectorize-io/hindsight-api:1.3.0-slim")
    .withNetwork(network)
    .withNetworkAliases("hindsight")
    .withExposedPorts(8888)
    .withEnvironment(env)
    .withWaitStrategy(Wait.forHttp("/health", 8888))
    .withStartupTimeout(300_000);
}

interface ContainerEndpoint {
  getHost(): string;
  getMappedPort(p: number): number;
}

/** Get mapped URLs from started containers. */
export function getUrls(containers: {
  postgres: ContainerEndpoint;
  inngest: ContainerEndpoint;
  hindsight?: ContainerEndpoint;
  rustfs?: ContainerEndpoint;
}) {
  return {
    databaseUrl: `postgresql://cogmo@${containers.postgres.getHost()}:${containers.postgres.getMappedPort(5432)}/cogmo`,
    inngestBaseUrl: `http://${containers.inngest.getHost()}:${containers.inngest.getMappedPort(8288)}`,
    ...(containers.hindsight && {
      hindsightUrl: `http://${containers.hindsight.getHost()}:${containers.hindsight.getMappedPort(8888)}`,
    }),
    ...(containers.rustfs && {
      s3Endpoint: `http://${containers.rustfs.getHost()}:${containers.rustfs.getMappedPort(9000)}`,
    }),
  };
}
