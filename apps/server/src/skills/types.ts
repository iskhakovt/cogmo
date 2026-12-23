import { z } from "zod";
import { SKILL_RISK_REASONS, type SkillRiskReason } from "./risk-reasons.js";

/**
 * Effects a skill may declare in its `SKILL.md` frontmatter. Drives the risk
 * classifier (P3.3) — `auto` skills declare none of the message/delete/financial
 * effects; `notify` admits idempotent writes; `approve` is forced by anything
 * destructive or external-messaging. Static analysis can also _detect_ effects
 * the manifest didn't declare and force them in.
 */
export const SKILL_EFFECTS = [
  "reads_memory",
  "writes_memory",
  "reads_user_data",
  "writes_user_data",
  "sends_email",
  "sends_message",
  "posts_public",
  "deletes_external",
  "financial",
  "reads_filesystem",
  "writes_filesystem",
  "spawns_subprocess",
] as const;

export const SkillEffectsSchema = z.array(z.enum(SKILL_EFFECTS));
export type SkillEffect = (typeof SKILL_EFFECTS)[number];
export type SkillEffects = z.infer<typeof SkillEffectsSchema>;

/**
 * JSON-serialisable value — the closure of what survives a JSONB round-trip
 * cleanly. `z.unknown()` would let `Date`, `BigInt`, `undefined` keys, or
 * functions through and they'd either throw on `JSON.stringify` or get
 * silently coerced.
 */
const JsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

/**
 * Generic JSON-Schema wrapper used for skill *outputs*. Outputs may be any
 * JSON Schema (string, number, array, object) — a skill that returns a
 * formatted message, a count, or an array doesn't need to wrap it in an
 * object. Zod's only job here is "this is a JSON-serialisable record" so the
 * store layer can round-trip JSONB safely; structural validation against the
 * schema itself happens at ajv-invoke time.
 *
 * Inputs use the stricter {@link SkillInputsSchema} — see its docstring.
 */
export const SkillIoSchema = z.record(z.string(), JsonValueSchema);
export type SkillIo = z.infer<typeof SkillIoSchema>;

/**
 * JSON-Schema wrapper for skill *inputs*. Inputs describe the LLM tool's
 * parameter object — both the Anthropic and OpenAI tool-call APIs require
 * `type: "object"`, and our internal `JsonSchema` (in `src/llm/types.ts`)
 * enforces the same literal. Pinning that constraint here at the manifest
 * boundary means:
 *
 * 1. `register` rejects bad inputs schemas at manifest-parse time with a
 *    precise error path (`inputs.type: expected literal "object"`), before
 *    any filesystem or DB write.
 * 2. The inferred TypeScript type for `manifest.inputs` carries `type:
 *    "object"` as a literal — the dynamic-tool-list builder can hand the
 *    value straight to the LLM provider's `JsonSchema` slot without an
 *    `as unknown` cast (the structural shapes match).
 *
 * `passthrough` keeps additional JSON-Schema keys (`additionalProperties`,
 * `enum`, `pattern`, etc.) without dropping or re-typing them — they're
 * round-tripped as `unknown` to the LLM, which is exactly what `JsonSchema`'s
 * index signature accepts.
 */
export const SkillInputsSchema = z
  .object({
    type: z.literal("object"),
    properties: z.record(z.string(), JsonValueSchema).optional(),
    required: z.array(z.string()).optional(),
  })
  .passthrough();
export type SkillInputs = z.infer<typeof SkillInputsSchema>;

/**
 * The schemas a deploy put live: the skill's `inputs` (the LLM tool schema and
 * the pre-flight check) and `outputs`, null for a skill with no output schema.
 * Register reads them from the skill's models, or from the frontmatter on the
 * legacy path (design/skills.md → Contracts).
 */
export const SkillSchemasSchema = z.object({
  inputs: SkillInputsSchema,
  outputs: SkillIoSchema.nullable(),
});
export type SkillSchemas = z.infer<typeof SkillSchemasSchema>;

/**
 * Manifest-declared secret entry. v1 supports a string (secret name only); the
 * binding object form belongs to stage 2 of `design/skills.md` → Secret
 * exposure and egress control, where a bound secret reaches the skill as an
 * opaque placeholder and `ctx.http` substitutes the real value at the request.
 * The binding fields are accepted at parse time so a skill author can write
 * them without re-versioning the manifest, but v1 ignores them at runtime.
 */
const SkillSecretSchema = z.union([
  z.string().min(1),
  z.object({
    name: z.string().min(1),
    binding: z
      .object({
        destination: z.string().min(1),
        substitute: z.union([z.literal("url"), z.string().startsWith("header:")]).optional(),
      })
      .optional(),
  }),
]);

/**
 * Egress allowlist. Absent means the skill has no network at all — `ctx.http`
 * refuses every destination — so reaching the internet is opted into per host
 * rather than out of. Entries are hostnames, optionally prefixed `*.` to
 * admit subdomains at any depth: `*.example.com` covers `api.example.com` and
 * `a.b.example.com`, but not `example.com` itself, which needs its own entry.
 * An entry may end in `:port`, which admits that port alone; the ports of one
 * without it are `BareEntryPorts`' (http-destination.ts).
 * A lone `*` does not parse — "anywhere" is the shape this block exists
 * to make unavailable. At least one label separator is required, which keeps
 * single-label internal names (`localhost`, a container alias) out — those
 * resolve onto the host's own network, which `ctx.http` refuses anyway.
 */
const SkillNetworkHostSchema = z
  .string()
  .min(1)
  .regex(
    // The host is bounded at 253 characters, whatever port follows. Each label
    // is bounded at 63 octets per RFC 1035; a longer one parses as a hostname
    // but cannot resolve, so accepting it would defer a manifest error to a
    // request failure. A port is 1 to 65535, with no leading zero. Both cases
    // and the digits are spelled out, since the generated JSON Schema has no
    // flags and Python's `\d` takes any script's digits.
    /^(?=[^:]{1,253}(?::|$))(\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(?::(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?$/,
    "must be a hostname of 253 characters or fewer, with labels of 63 or fewer, optionally prefixed '*.' and followed by ':' and a port from 1 to 65535 — no scheme or path",
  );

export const SkillNetworkSchema = z.object({
  allow: z
    .array(SkillNetworkHostSchema)
    .min(1)
    .describe(
      "An entry stands for ports 80 and 443; name any other, as in api.example.com:8443, which admits that port alone.",
    ),
});

const SkillResourcesSchema = z.object({
  memory_mb: z.number().int().positive().max(2048).optional(),
  wall_clock_s: z.number().int().positive().max(600).optional(),
  cpu_shares: z.number().int().positive().max(4).optional(),
});

const SkillBudgetSchema = z.object({
  daily_usd: z.number().positive().optional(),
  monthly_usd: z.number().positive().optional(),
  per_invocation_usd_cap: z.number().positive().optional(),
});

/** `words` as an alternation matching each in either ASCII case: `rc` → `[Rr][Cc]`. */
function caseless(...words: ReadonlyArray<string>): string {
  const spelled = words.map((word) =>
    [...word].map((ch) => `[${ch.toUpperCase()}${ch.toLowerCase()}]`).join(""),
  );
  return `(?:${spelled.join("|")})`;
}

/**
 * A PEP 440 version: `packaging`'s `VERSION_PATTERN` (PEP 440 Appendix B),
 * which every installer accepts, alternative spellings (`v1.0`, `1.0-1`,
 * `1.0_alpha1`) included. PEP 440 reads a version's letters case-insensitively;
 * the pattern spells both cases out instead of carrying an `i` flag, because
 * the generated JSON Schema drops flags.
 */
const PEP440_VERSION =
  `${caseless("v")}?(?:[0-9]+!)?[0-9]+(?:\\.[0-9]+)*` +
  `(?:[-_.]?${caseless("alpha", "a", "beta", "b", "preview", "pre", "c", "rc")}[-_.]?[0-9]*)?` +
  `(?:-[0-9]+|[-_.]?${caseless("post", "rev", "r")}[-_.]?[0-9]*)?` +
  `(?:[-_.]?${caseless("dev")}[-_.]?[0-9]*)?` +
  "(?:\\+[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*)?";

/**
 * Direct Python dep declared in `SKILL.md`. Strict `name==version` only. The
 * regex rejects ranges (`>=`, `<`), extras (`pkg[foo]`), URL/git specifiers,
 * and bare names — see `design/skills.md` → Dependencies for the rationale.
 * Transitive resolution lives in the generated `requirements.lock`.
 *
 * Name segment matches the PEP 508 distribution-name grammar (letter/digit at
 * the boundary, `._-` interior); the version is `PEP440_VERSION`, so a
 * malformed one fails at manifest parse rather than at uv's compile.
 */
export const SkillDependencySchema = z
  .string()
  .regex(
    new RegExp(`^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?==${PEP440_VERSION}$`),
    "must be 'name==version' with a PEP 440 version (no ranges, extras, URLs, or git refs)",
  );

/**
 * A pin as a stored deploy record holds it: one the manifest grammar accepts,
 * or one the looser grammar earlier records were written under.
 */
const RecordedDependencySchema = z.union([
  SkillDependencySchema,
  z
    .string()
    .regex(/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?==[a-zA-Z0-9.+!-]+$/i, "must be 'name==version'"),
]);

/**
 * Canonical manifest schema for `SKILL.md` frontmatter. Source of truth for
 * the deploy contract; five consumers read it (register RPC, classifier,
 * dispatcher, tool registrar, dependency populator) — defining the shape once
 * prevents drift.
 *
 * `isolation` only applies to `tier: container`; on `tier: wasm` the field is
 * silently coerced to `undefined` because Pyodide ships single-heap CPython
 * with no subinterpreter support. `cron` triggers require a `schedule`.
 */
export const SkillManifestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_-]*$/, "name must be lowercase, start with a letter"),
    description: z.string().min(10).max(500),

    tier: z.enum(["wasm", "container"]),
    isolation: z.enum(["subinterpreter", "recycle"]).optional(),

    triggers: z.array(z.enum(["manual", "cron", "event"])).default(["manual"]),
    schedule: z.string().optional(),

    /** The legacy schema path: a skill with an `Input` model on the import path declares none. */
    inputs: SkillInputsSchema.optional(),
    outputs: SkillIoSchema.optional(),

    effects: SkillEffectsSchema.default([]),
    secrets: z.array(SkillSecretSchema).default([]),

    dependencies: z.array(SkillDependencySchema).default([]),

    network: SkillNetworkSchema.optional(),

    resources: SkillResourcesSchema.optional(),

    cost_per_call_usd: z.number().nonnegative().default(0),
    budget: SkillBudgetSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.triggers.includes("cron") && !manifest.schedule) {
      ctx.addIssue({
        code: "custom",
        path: ["schedule"],
        message: "schedule is required when 'cron' is in triggers",
      });
    }
  })
  .transform((manifest) => {
    // tier: wasm has no isolation knob (single-heap WASM CPython). Drop the
    // field silently rather than rejecting — friendlier to skill authors who
    // copy a container manifest as a starting point.
    if (manifest.tier === "wasm" && manifest.isolation !== undefined) {
      return { ...manifest, isolation: undefined };
    }
    return manifest;
  });
export type SkillManifest = z.infer<typeof SkillManifestSchema>;

/**
 * Names a `classifier_log` row may carry for these reasons, read as the reason
 * each names.
 */
const LEGACY_RISK_REASONS: ReadonlyMap<string, SkillRiskReason> = new Map([
  ["tier1_unhardened", "wasm_unhardened"],
  ["tier2_unenforced", "container_unenforced"],
  ["tier2_shared_worker", "container_shared_worker"],
]);

/** The enforcement flags the classifier read on a deploy. */
const ClassifierLogCapabilitiesSchema = z.object({
  wasmHardened: z.boolean(),
  reviewPanel: z.boolean(),
  /** Rows written before the flag was recorded read false. */
  wasmMemoryBounded: z.boolean().default(false),
  egressListener: z.boolean().default(false),
});

/** Capability keys a row may carry, read as the flag each names. */
const LEGACY_CAPABILITY_KEYS: ReadonlyMap<
  string,
  keyof z.infer<typeof ClassifierLogCapabilitiesSchema>
> = new Map([
  ["tier1Hardened", "wasmHardened"],
  ["tier1MemoryBounded", "wasmMemoryBounded"],
]);

function readLegacyReason(value: unknown): unknown {
  return typeof value === "string" ? (LEGACY_RISK_REASONS.get(value) ?? value) : value;
}

function readLegacyCapabilities(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, flag]) => [LEGACY_CAPABILITY_KEYS.get(key) ?? key, flag]),
  );
}

/**
 * A suppression a passing `skill.py` carries, as register's CPython checks
 * read it (design/skills.md → Register-time CPython checks → Suppressions):
 * the tool, one rule the comment names, and the comment's 1-based line.
 */
export const SkillSuppressionSchema = z.object({
  tool: z.enum(["ruff", "pyrefly"]),
  code: z.string().min(1),
  line: z.number().int().positive(),
});
export type SkillSuppression = z.infer<typeof SkillSuppressionSchema>;

/**
 * Why a deploy's tests did not run: register's reasons, in the order it
 * decides them (design/skills.md → Register-time tests → Which registers run
 * the suite), then a rollback's. `wasm_tier_held` stays once the hold lifts,
 * and `no_offline_session` with no writer, so stored rows still parse.
 */
const SKILL_TESTS_NOT_RUN = [
  "no_sandbox",
  "no_test_file",
  "tip_is_main",
  "wasm_tier_held",
  "no_offline_session",
  "no_shared_venv",
  "image_lacks_runner",
  "rollback",
] as const;
export type SkillTestsNotRun = (typeof SKILL_TESTS_NOT_RUN)[number];

/**
 * Whether a deploy's tests ran: `passed` with the count of tests the run
 * held, or `not_run` with its reason. A refused register writes no row, so
 * no record holds a failure.
 */
const SkillTestsRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("passed"), count: z.number().int().positive() }),
  z.object({ kind: z.literal("not_run"), reason: z.enum(SKILL_TESTS_NOT_RUN) }),
]);
export type SkillTestsRecord = z.infer<typeof SkillTestsRecordSchema>;

/**
 * What the classifier records on every deploy. Stored as JSONB on
 * `skill_deploys.classifier_log`; replayed in the audit UI and used by the
 * deploy-pipeline graduation logic. P3.1 stub-`register` writes a constant
 * blob with `classifier_version: "stub-0"`; P3.3 fills in real values without
 * a schema change.
 */
export const ClassifierLogSchema = z.object({
  classifier_version: z.string().min(1),
  risk_tier: z.enum(["auto", "notify", "approve"]),
  declared_effects: SkillEffectsSchema,
  detected_effects: SkillEffectsSchema,
  declared_secrets: z.array(z.string().min(1)),
  declared_dependencies: z.array(RecordedDependencySchema).default([]),
  validation_errors: z.array(z.string()),
  /**
   * Every reason that applies to the tier (design/skills.md → Risk tiers
   * without a human → Reasons). Empty on rows written before the classifier
   * recorded them. Legacy names are read through `LEGACY_RISK_REASONS`.
   */
  reasons: z.array(z.preprocess(readLegacyReason, z.enum(SKILL_RISK_REASONS))).default([]),
  /**
   * The manifest's `network.allow`; null without a `network:` block, and on
   * rows written before the classifier recorded it.
   */
  declared_network: z.array(z.string()).nullable().default(null),
  /**
   * The enforcement flags the tier was computed against. Absent on rows
   * written before the classifier recorded them. Legacy keys are read
   * through `LEGACY_CAPABILITY_KEYS`.
   */
  capabilities: z.preprocess(readLegacyCapabilities, ClassifierLogCapabilitiesSchema).optional(),
  /**
   * The release version of the toolchain register's CPython checks ran, as
   * the skills image baked it (design/skills.md → Register-time CPython
   * checks); null where none ran: no sandbox backend configured, a rollback,
   * and rows written before the checks.
   */
  toolchain_version: z.string().min(1).nullable().default(null),
  /**
   * Every suppression the checks accepted in `skill.py`. Empty where none ran,
   * on rollback rows, and on rows written before the checks recorded them.
   */
  suppressions: z.array(SkillSuppressionSchema).default([]),
  /**
   * Whether register ran the skill's tests (design/skills.md → Register-time
   * tests → The record); a rollback records `not_run: rollback`. Null, not
   * recorded, on rows written before the tests.
   */
  tests: SkillTestsRecordSchema.nullable().default(null),
});
export type ClassifierLog = z.infer<typeof ClassifierLogSchema>;

/**
 * Per-invocation input/output blobs. The per-skill JSON Schema is enforced
 * at invoke time by ajv against the manifest's declared `inputs`/`outputs`;
 * here we just guarantee "valid JSON-shaped" — using `JsonValueSchema`
 * rather than `z.unknown()` so a bypass writer (future bug, store called
 * from another path) can't slip a `Date`/`BigInt`/`undefined` past the
 * JSONB boundary. `architecture-rules.md` mandates Zod on read AND write for
 * every JSONB column.
 */
export const SkillInvocationInputsSchema = JsonValueSchema;
export const SkillInvocationOutputSchema = JsonValueSchema;

/**
 * Per-run resource metrics persisted as JSONB on `skill_runs.resource_usage`.
 * Populated by the host at finalisation time:
 *
 * - `wallClockMs` — `finishedAt - createdAt` for every run, including
 *   timeouts and crashes. Always set.
 * - `peakMemoryBytes` — `resource.getrusage(RUSAGE_SELF).ru_maxrss * 1024`
 *   reported by the container supervisor's per-task child before it emits
 *   `task_result`. Linux `ru_maxrss` is in kilobytes, so we scale to
 *   bytes for consistency. `null` for wasm (Pyodide WASM heap is
 *   process-wide via `getrusage` — would inflate under concurrent
 *   workers), and `null` for container runs that didn't complete normally
 *   (wall-clock kill, crash) since the supervisor synthesises the
 *   `task_result` without rusage in those cases.
 *
 * Shape mirrors `coding_tasks.resource_usage` — one blob per "what the
 * sandbox cost us." Adding CPU time / I/O bytes / fork count later is a
 * Zod-schema extension, no migration.
 */
export const SkillRunResourceUsageSchema = z.object({
  wallClockMs: z.number().int().nonnegative(),
  peakMemoryBytes: z.number().int().nonnegative().nullable(),
});
export type SkillRunResourceUsage = z.infer<typeof SkillRunResourceUsageSchema>;
