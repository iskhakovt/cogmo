// The import direction of design/boundaries.md. `pnpm depcruise` runs it.
//
// The rules see runtime imports only: `tsPreCompilationDeps: false` reads each
// file as TypeScript emits it, so an import used only as a type is not there.
//
// Violations that exist are recorded in the baseline,
// `.dependency-cruiser-known-violations.json`; a new one fails, and so does an
// entry whose violation is gone. After removing a violation, drop its entry:
//
//   pnpm depcruise --baseline --baseline-mode shrink-only
//
// That mode never adds an entry. Don't edit the file by hand.

const STORES = "/store/";
const SCHEMA_BARREL = "^src/db/schemas\\.ts$";
const WIRING = "^src/(boot/|main\\.ts$|db/schemas\\.ts$|temporal/workflows\\.ts$)";

/** Each vendor library, and the files that adapt it. Temporal is imported beside use cases on purpose. */
const VENDORS = [
  { vendor: "grammy", home: "^src/transport/adapters/telegram/" },
  { vendor: "@anthropic-ai/sdk", home: "^src/llm/" },
  { vendor: "openai", home: "^src/(llm|voice)/" },
  { vendor: "@ai-sdk/[^/]+", home: "^src/llm/" },
  { vendor: "ai", home: "^src/(llm/|agent/image-tools\\.ts$)" },
  { vendor: "@vectorize-io/hindsight-client", home: "^src/memory/" },
  { vendor: "@modelcontextprotocol/sdk", home: "^src/mcp/" },
  {
    vendor: "@octokit/[^/]+",
    home: "^src/(agent/coding/(open|close-task)-pr|skills/configure-remote)\\.ts$",
  },
  { vendor: "@aws-sdk/[^/]+", home: "^src/(transport/attachment-store|agent/files)\\.ts$" },
  { vendor: "dockerode", home: "^src/sandbox/" },
  { vendor: "mockttp", home: "^src/skills/egress/" },
  { vendor: "postgres", home: "^src/(db/|setup/index\\.ts$|seed\\.ts$)" },
  { vendor: "@orpc/server", home: "^src/web/" },
  { vendor: "@connectrpc/[^/]+", home: "^src/connector/" },
];

/** Matches a library by its path, or by its bare name where it doesn't resolve. */
const library = (name) => `(^|node_modules/)${name}(/|$)`;

/** @type {import("dependency-cruiser").IConfiguration} */
export default {
  forbidden: [
    {
      name: "no-runtime-loop",
      comment: "Two files that import each other at runtime can load half-initialised.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "drizzle-in-stores",
      comment: "Queries live in stores (.agents/rules/store-pattern.md).",
      severity: "error",
      from: { pathNot: [STORES, "^src/db/"] },
      to: { path: library("drizzle-orm") },
    },
    ...VENDORS.map(({ vendor, home }) => ({
      name: `vendor-in-adapter: ${vendor}`,
      comment: "A vendor library is imported only by its adapter.",
      severity: "error",
      from: { pathNot: [home, WIRING] },
      to: { path: library(vendor) },
    })),
    {
      name: "features-inward",
      comment: "A feature imports no entry point and no channel adapter.",
      severity: "error",
      from: {
        path: "^src/(agent|skills|mcp|secrets|voice|liveness|serve|transport)/",
        // Not features: stores, and transport's adapters and entry points.
        pathNot: [STORES, "^src/transport/(adapters/|namespaces/|(registry|transport)\\.ts$)"],
      },
      to: { path: "^src/(cli|setup|web|boot|transport/adapters)/" },
    },
    {
      name: "schema-in-stores",
      comment: "A schema file's tables are read by stores, of any module.",
      severity: "error",
      from: { pathNot: [STORES, SCHEMA_BARREL] },
      to: { path: ["/store/schema[./]", SCHEMA_BARREL] },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: ["\\.test\\.ts$", "/test/"] },
    tsPreCompilationDeps: false,
    // Paths through `node_modules/<name>`, not pnpm's versioned store, so a
    // dependency bump leaves the baseline alone.
    preserveSymlinks: true,
    tsConfig: { fileName: "tsconfig.json" },
    baseline: { staleEntriesSeverity: "error" },
  },
};
