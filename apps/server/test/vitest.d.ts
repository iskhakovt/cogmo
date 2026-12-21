// Top-level `export {}` turns this file into a module so the
// `declare module "vitest"` block below augments vitest's existing
// types instead of replacing them. Without it, TypeScript reads it as
// a script and the `declare module` shadows every export from the real
// `vitest` package — `describe`/`expect`/`it`/etc. all start failing
// to resolve in any test file that pulls this d.ts into scope.
export {};

declare module "vitest" {
  export interface ProvidedContext {
    /** The e2e stack's database. Integration files each get their own: see `fileDatabaseUrl()`. */
    e2eDatabaseUrl: string;
    /** The e2e stack's Inngest. Integration workers each get their own: see `inngestWorkers`. */
    inngestBaseUrl: string;
    /**
     * One Inngest dev server per integration worker slot, indexed by
     * `VITEST_POOL_ID - 1`. Read through `workerInngestBaseUrl()`.
     */
    inngestWorkers: ReadonlyArray<{ baseUrl: string; gatewayUrl: string }>;
    inngestEventKey: string;
    /** Integration setup: the one Temporal dev server's frontend, `host:port`. */
    temporalAddress: string;
    /**
     * One Temporal namespace per integration worker slot, indexed by
     * `VITEST_POOL_ID - 1`. Read through `fileTemporal()`.
     */
    temporalNamespaces: ReadonlyArray<string>;
    /** The e2e stack's Temporal, and the namespace and task queue the app container's worker polls. */
    e2eTemporal: { address: string; namespace: string; taskQueue: string };
    hindsightUrl: string;
    /** Bearer token the integration/e2e Hindsight container enforces. */
    hindsightApiKey: string;
    /** The e2e stack's seeded user. Integration files each seed their own: see `fileDefaultUserId()`. */
    e2eDefaultUserId: string;
    /**
     * Integration setup: the Postgres container's maintenance database, from
     * which each test file clones its own (`test/integration-database.ts`).
     */
    postgresAdminUrl: string;
    /**
     * Integration setup: the Telegram Bot API mock each file's seeded
     * `telegram` channel points at.
     */
    telegramMockUrl: string;
    /**
     * URL of the in-process MCP echo server (Streamable HTTP, stateless).
     * Provided by the integration setup; absent for unit/e2e setups.
     * Tests seed it into an `mcp_servers` row so the production
     * `HostRunner` reaches it via `StreamableHTTPClientTransport`.
     */
    mcpEchoUrl: string;
    /**
     * Directory the integration setup creates for skills bare repos; each
     * test file's `COGMO_SKILLS_PATH` is a fresh directory under it. Absent
     * for unit/e2e setups.
     */
    skillsRoot: string;
    /**
     * Docker container ID of the running app container. Provided by the
     * e2e setup; absent for unit/integration setups (those don't build
     * the image at all). Tests that need to invoke the bundled binary
     * for a one-shot CLI assertion can `docker exec` against this id.
     */
    appContainerId: string;
    /** The e2e app container's web port, as the host reaches it: the Direct routes. */
    e2eWebUrl: string;
    /**
     * Path of the PGlite data-dir dump every `createTestDatabase()` restores.
     * Provided by `src/test/pglite-setup.ts` to each project that lists it.
     */
    pgliteSnapshot: string;
  }
}
