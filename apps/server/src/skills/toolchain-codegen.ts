import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  ENTRYPOINT_RULE,
  ENTRYPOINT_SIGNATURE,
  SKILL_BODY_MAX_CHARACTERS,
  SKILL_BODY_MAX_LINES,
} from "./ast-rules.js";
import { RUNTIME_PACKAGES } from "./runtime-packages.js";
import { NOTHING_TO_REPORT } from "./skill-result.js";
import { PYYAML_VERSION, SKILLS_CHECK_COMMAND } from "./toolchain.js";
import { SKILL_EFFECTS, SkillManifestSchema } from "./types.js";

/**
 * The skills repo toolchain's generated files (design/skills-deploy.md → The skills
 * repo toolchain), relative to the repo root.
 * `pnpm --filter cogmo codegen:toolchain` writes them, and a unit test fails
 * when the checked-in copies differ.
 */
export const GENERATED_TOOLCHAIN_FILES = {
  pyproject: "packages/skills-runtime/toolchain/pyproject.toml",
  claudeMd: "packages/skills-runtime/toolchain/CLAUDE.md",
  manifestSchema: "packages/skills-runtime/toolchain/.cogmo/skill.schema.json",
  paths: "packages/skills-runtime/toolchain/.cogmo/paths",
} as const;

/** The header of each generated file, which lands in the skills repo, where cogmo's paths mean nothing. */
const GENERATED_BY = "Generated; do not edit.";

/** The toolchain's root entries, which `.cogmo/paths` lists. */
const TOOLCHAIN_ENTRIES = ["pyproject.toml", "uv.lock", "CLAUDE.md", ".gitignore", ".cogmo"];

/**
 * The dev group's tools, pinned exactly and bumped by hand, followed by
 * `uv lock` in `packages/skills-runtime/toolchain/`. pydantic joins them from
 * `RUNTIME_PACKAGES`.
 */
const TOOL_PINS: Readonly<Record<string, string>> = {
  pyrefly: "1.5.3",
  pytest: "9.2.0",
  "pytest-asyncio": "1.5.0",
  ruff: "0.17.8",
};

/**
 * What `.cogmo/prepare` imports. A group of its own, so a skill's checks never
 * see a package the skill did not declare.
 */
const PREPARE_PINS: Readonly<Record<string, string>> = {
  pyyaml: PYYAML_VERSION,
};

/**
 * The suppressions a file may carry: `.cogmo/suppressions.py`'s
 * `MAX_SUPPRESSIONS`, which a unit test pins this to.
 */
const MAX_SUPPRESSIONS = 100;

/**
 * What a skill imports besides the stdlib and its declared dependencies, and
 * what `test_skill.py` also may: `.cogmo/imports.py`'s `RUNTIME_ROOTS` and
 * `TEST_ROOTS`, which a unit test pins these to.
 */
const IMPORT_RUNTIME_ROOTS = ["pydantic", "pydantic_core", "cogmo_ctx"];
const IMPORT_TEST_ROOTS = ["pytest", "pytest_asyncio", "skill"];

/**
 * Register's cap on a skill's suite: `cogmo_skills_runtime.skill_tests`'s
 * `SUITE_TIMEOUT_S`, which a unit test pins this to.
 */
const SUITE_CAP_S = 60;

/**
 * The verify stage's ruff rule set (design/skills-authoring.md → Verify stage, Types and
 * lint), with PGH004, which refuses a `noqa` that names no rule, and RUF100
 * and RUF102, which refuse one that suppresses nothing or names no rule ruff
 * knows (Register-time CPython checks → Suppressions).
 */
const RUFF_RULES = ["E", "F", "B", "BLE", "S", "ASYNC", "PGH004", "RUF100", "RUF102"];

/** The pins `pyproject.toml` derives from the skills image's build. */
export interface ToolchainPins {
  /** The image's uv, `docker-bake.hcl`'s `UV_VERSION` default. */
  uvVersion: string;
  /** The image's Python minor, `packages/skills-runtime/.python-version`. */
  pythonMinor: string;
  /** The image's exact Python, from `images/skills/Dockerfile`'s final `FROM`. */
  pythonVersion: string;
}

/** Read {@link ToolchainPins} from the repo at `repoRoot`. */
export function readToolchainPins(repoRoot: string): ToolchainPins {
  const bake = readFileSync(join(repoRoot, "docker-bake.hcl"), "utf8");
  const uvVersion = /variable\s+"UV_VERSION"\s*\{\s*default\s*=\s*"([^"]+)"/.exec(bake)?.[1];
  if (uvVersion === undefined) throw new Error("docker-bake.hcl declares no UV_VERSION default");
  const pythonMinor = readFileSync(
    join(repoRoot, "packages/skills-runtime/.python-version"),
    "utf8",
  ).trim();
  if (!/^\d+\.\d+$/.test(pythonMinor)) {
    throw new Error(
      `packages/skills-runtime/.python-version holds '${pythonMinor}', not a Python minor`,
    );
  }
  const dockerfile = readFileSync(join(repoRoot, "images/skills/Dockerfile"), "utf8");
  const finalFrom = dockerfile.split("\n").findLast((line) => /^FROM\s/i.test(line)) ?? "";
  const pythonVersion = /\bpython:(\d+\.\d+\.\d+)-slim\b/.exec(finalFrom)?.[1];
  if (pythonVersion === undefined) {
    throw new Error(
      `images/skills/Dockerfile's final FROM names no python:<X.Y.Z>-slim image: ${finalFrom}`,
    );
  }
  if (!pythonVersion.startsWith(`${pythonMinor}.`)) {
    throw new Error(
      `images/skills/Dockerfile's final FROM runs Python ${pythonVersion}, not on .python-version's ${pythonMinor}`,
    );
  }
  return { uvVersion, pythonMinor, pythonVersion };
}

/**
 * The toolchain's `pyproject.toml`: a virtual project whose dev group is the
 * tools `.cogmo/verify` runs and the runtime's pydantic, uv pinned to the
 * image's, and `[tool.uv.pip]` set so a plain `uv pip compile` here writes
 * register's lockfile bytes: register's compile runs on the image's
 * interpreter, so this one resolves for its exact version.
 */
export function renderToolchainPyproject(pins: ToolchainPins): string {
  const group = (packages: Readonly<Record<string, string>>) =>
    Object.entries(packages)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, version]) => `    "${name}==${version}",`);
  return [
    `# ${GENERATED_BY}`,
    "",
    "[project]",
    'name = "cogmo-skills"',
    'version = "0"',
    `requires-python = "==${pins.pythonMinor}.*"`,
    "dependencies = []",
    "",
    "[dependency-groups]",
    "dev = [",
    ...group({ ...TOOL_PINS, pydantic: RUNTIME_PACKAGES.pydantic }),
    "]",
    "prepare = [",
    ...group(PREPARE_PINS),
    "]",
    "",
    "[tool.uv]",
    "package = false",
    `required-version = "==${pins.uvVersion}"`,
    "",
    "[tool.uv.pip]",
    `python-version = "${pins.pythonVersion}"`,
    "generate-hashes = true",
    "no-header = true",
    'only-binary = [":all:"]',
    "",
    "[tool.ruff]",
    "line-length = 120",
    'extend-exclude = [".cogmo"]',
    "",
    "[tool.ruff.lint]",
    `select = [${RUFF_RULES.map((rule) => `"${rule}"`).join(", ")}]`,
    "",
    "[tool.ruff.lint.per-file-ignores]",
    '"**/test_skill.py" = ["S101"]',
    "",
    "[tool.pyrefly]",
    'search-path = [".cogmo"]',
    'enabled-ignores = ["pyrefly"]',
    // pyrefly's JSON lists warnings beside the errors, and register reports
    // each entry as a finding once an error fails the check.
    'min-severity = "error"',
    "",
    "[tool.pyrefly.errors]",
    "unused-ignore = true",
    "",
    "[tool.pytest.ini_options]",
    'pythonpath = [".cogmo"]',
    'asyncio_mode = "auto"',
    'asyncio_default_fixture_loop_scope = "function"',
    "",
  ].join("\n");
}

type JsonSchema = Record<string, unknown>;

function isSchema(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The frontmatter's JSON Schema: what an author writes, so defaults leave fields optional. */
function manifestSchema(): JsonSchema {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(SkillManifestSchema, { io: "input" });
  return rest;
}

/** `.cogmo/skill.schema.json`: the JSON Schema of `SKILL.md`'s frontmatter. */
export function renderSkillManifestSchema(): string {
  const document = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $comment: GENERATED_BY,
    title: "SKILL.md frontmatter",
    ...manifestSchema(),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** `.cogmo/paths`: the toolchain's root entries, one per line. */
export function renderToolchainPaths(): string {
  return `${TOOLCHAIN_ENTRIES.join("\n")}\n`;
}

/** What a frontmatter field means beyond its shape, keyed by field. */
const FIELD_NOTES: Readonly<Record<string, string>> = {
  name: "The skill's directory, `skills/<name>/`.",
  description: "The model reads it to choose the skill.",
  tier: "`wasm` runs in Pyodide and installs only pure-Python wheels.",
  isolation: "Container tier only.",
  schedule: `A cron expression; required with the \`cron\` trigger. The user is sent what each scheduled run returns, as text. ${NOTHING_TO_REPORT}`,
  inputs: "Only for a skill without an `Input` model, which is otherwise the one source.",
  outputs: "Only for a skill without an `Output` model, which is otherwise the one source.",
  effects: "Every effect the code has, from the list below.",
  secrets: "The names the code reads with `ctx.secrets.get`.",
  dependencies: "Direct dependencies, each pinned exactly.",
  network:
    "The hosts the skill may reach, through `ctx.http` or a container-tier skill's own HTTP client; none when absent. An entry admits ports 80 and 443; name another as `host:port`.",
};

function code(value: string): string {
  return `\`${value}\``;
}

function listOf(values: readonly unknown[]): string {
  return values.map((value) => code(String(value))).join(", ");
}

/** `values` in code, the last joined by "and". */
function inWords(values: readonly string[]): string {
  return `${listOf(values.slice(0, -1))} and ${listOf(values.slice(-1))}`;
}

/** A field's shape in words, from its JSON Schema. */
function describeShape(name: string, schema: JsonSchema): string {
  const { type, items, properties } = schema;
  if (Array.isArray(schema.enum)) return `one of ${listOf(schema.enum)}`;
  if (type === "string") {
    const pattern = typeof schema.pattern === "string" ? ` matching ${code(schema.pattern)}` : "";
    const { minLength, maxLength } = schema;
    const length =
      typeof maxLength === "number"
        ? `, ${typeof minLength === "number" ? `${minLength} to ` : "at most "}${maxLength} characters`
        : "";
    return `a string${pattern}${length}`;
  }
  if (type === "number") {
    return typeof schema.minimum === "number" ? `a number, at least ${schema.minimum}` : "a number";
  }
  if (type === "array" && isSchema(items)) {
    if (name === "effects") return "a list of effects";
    if (Array.isArray(items.enum)) return `a list of ${listOf(items.enum)}`;
    if (items.type === "string" && typeof items.pattern === "string") {
      return `a list of strings matching ${code(items.pattern)}`;
    }
    return "a list";
  }
  if (type === "object") {
    return isSchema(properties) ? `an object with ${listOf(Object.keys(properties))}` : "an object";
  }
  throw new Error(`the frontmatter field ${name} has a shape CLAUDE.md cannot describe`);
}

/** One line per frontmatter field: its shape, default and note. */
function frontmatterFields(): string[] {
  const schema = manifestSchema();
  const { properties } = schema;
  if (!isSchema(properties)) throw new Error("the frontmatter schema has no properties");
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const unknownNotes = Object.keys(FIELD_NOTES).filter((name) => !(name in properties));
  if (unknownNotes.length > 0) {
    throw new Error(`CLAUDE.md notes fields the frontmatter lacks: ${unknownNotes.join(", ")}`);
  }
  return Object.entries(properties).map(([name, field]) => {
    if (!isSchema(field)) throw new Error(`the frontmatter field ${name} has no schema`);
    const fallback = "default" in field ? `; default ${code(JSON.stringify(field.default))}` : "";
    const note = FIELD_NOTES[name];
    return [
      `- ${code(name)}${required.has(name) ? " (required)" : ""}: ${describeShape(name, field)}${fallback}.`,
      ...(note === undefined ? [] : [note]),
    ].join(" ");
  });
}

/**
 * The skills repo's `CLAUDE.md`: the authoring convention, its frontmatter
 * fields from `SkillManifestSchema`, its effects from `SKILL_EFFECTS`, and
 * the checks that must pass. Its reader has no shell, so it names no command
 * to run.
 */
export function renderToolchainClaudeMd(): string {
  const owned = TOOLCHAIN_ENTRIES.map((entry) => (entry === ".cogmo" ? ".cogmo/" : entry));
  return [
    `<!-- ${GENERATED_BY} -->`,
    "",
    "# Cogmo skills",
    "",
    "Cogmo's skill library. A branch deploys one skill: it changes that skill's files and nothing else.",
    "",
    "## Layout",
    "",
    "Each skill is a directory `skills/<name>/` holding only:",
    "",
    "- `SKILL.md`: YAML frontmatter, then a body saying when to use the skill.",
    "- `skill.py`: the entrypoint.",
    "- `requirements.lock`: the lockfile, when the skill declares dependencies.",
    "- `test_skill.py`: a pytest test for each example, and one for a failure.",
    "",
    "Nothing else goes in it, so no `__init__.py`: a skill directory is no package. `test_skill.py` imports the skill by its module name, `from skill import run`, with `Input` and `Output` when it has them (`from skill import Input, Output, run`), never relatively.",
    "",
    `Cogmo owns ${inWords(owned)}, and replaces them on each release. They are read-only: a branch that changes one is refused.`,
    "",
    "## skill.py",
    "",
    "```python",
    "from pydantic import BaseModel",
    "",
    "from cogmo_ctx import Ctx, SkillError",
    "",
    "",
    "class Input(BaseModel):",
    "    city: str",
    "",
    "",
    "class Output(BaseModel):",
    "    summary: str",
    "",
    "",
    `${ENTRYPOINT_SIGNATURE}: ...`,
    "```",
    "",
    "- `Input` and `Output` are the skill's contract: register derives the tool's schemas from them.",
    "- Raise `SkillError(kind, message)` for an expected failure, with `retryable=True` when a later attempt may succeed (an outage, a rate limit). Never catch an exception to return success: any other exception is a defect.",
    '- Reach the outside only through `ctx`. Pass `ctx.run()["key"]` as the `Idempotency-Key` header of a write request, which `ctx.http` does not add itself: a destination that honours it acts once however often the call is retried. A skill that makes several writes appends to the key a fixed suffix of each one\'s own.',
    "",
    "Register refuses a `skill.py` that breaks any of these:",
    "",
    `- At most ${SKILL_BODY_MAX_LINES} lines and ${SKILL_BODY_MAX_CHARACTERS} characters.`,
    `- ${ENTRYPOINT_RULE}`,
    "- No code built at run time: no `exec`, `eval`, `compile` or `__import__`, no `importlib.import_module`, and no `getattr` on an imported module by a computed name.",
    "- Each `ctx.memory` and `ctx.files` call's effect declared. A literal URL's host is in `network.allow`, and a literal secret name in `secrets`.",
    "",
    "## test_skill.py",
    "",
    `Register checks \`test_skill.py\` as it checks \`skill.py\`: at most ${SKILL_BODY_MAX_LINES} lines and ${SKILL_BODY_MAX_CHARACTERS} characters, and the checks below. Besides what \`skill.py\` may import, the standard library, ${listOf(IMPORT_RUNTIME_ROOTS)} and the modules a declared dependency installs, it may import ${inWords(IMPORT_TEST_ROOTS)}. The frontmatter declares no test-only dependency, so a test mocks \`ctx\`. No suite reaches a real host, so a test that needs a real answer fails. Register also runs the suite, on CPython whatever the skill's tier, within ${SUITE_CAP_S} s: one that runs longer passes \`.cogmo/verify\` and is refused.`,
    "",
    "## SKILL.md frontmatter",
    "",
    "`.cogmo/skill.schema.json` is its JSON Schema.",
    "",
    ...frontmatterFields(),
    "",
    "Effects:",
    "",
    ...SKILL_EFFECTS.map((effect) => `- ${code(effect)}`),
    "",
    "## Dependencies",
    "",
    "List each direct dependency as `name==version` under `dependencies`, and nothing else: Cogmo writes `requirements.lock` from that list before it runs the checks, and removes it when the list is empty. Never write or edit the file. Only wheels are installed, so a dependency with none for the image's Python is refused.",
    "",
    `Skills share the runtime's pydantic: when a dependency needs it, also declare \`pydantic==${RUNTIME_PACKAGES.pydantic}\`. Do not add a dependency to \`pyproject.toml\`: its packages are Cogmo's tools, not the skill's.`,
    "",
    "## Checks",
    "",
    `Cogmo runs ${code(SKILLS_CHECK_COMMAND)} on the finished branch, with no network. It checks each skill changed since the commit the branch was cut from, in this order: the suppression rule below, ruff, \`ruff format --check\`, pyrefly and pytest. All must pass.`,
    "",
    "Before the checks Cogmo formats `skill.py` and `test_skill.py`, so write the code and leave its layout alone. It also undoes the change to a file left empty: one the branch started with returns to that version, any other is deleted. To delete or restore a file, empty it.",
    "",
    `Fix a finding rather than suppress it. A suppression names its rule and covers one line: \`# noqa: <code>\` or \`# ruff: ignore[<code>]\` for ruff, \`# pyrefly: ignore[<error>]\` for pyrefly; pyrefly ignores \`# type: ignore\`. One that suppresses nothing, or names no rule the tool knows, is itself a finding. Register refuses a pragma that covers more (\`# ruff: noqa\`, \`# ruff: file-ignore\`, \`# ruff: disable\`, \`# pyrefly: ignore-errors\`), one that names no rule (\`# noqa\`, \`# pyrefly: ignore\`), the formatter's (\`# fmt: off\`, \`# fmt: on\`, \`# fmt: skip\`, \`# yapf: disable\`, \`# yapf: enable\`), and more than ${MAX_SUPPRESSIONS} in a file, and records each suppression in \`skill.py\` on the deploy for review.`,
    "",
  ].join("\n");
}
