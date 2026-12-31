import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { repoRoot } from "../test/repo-root.js";
import { RUNTIME_PACKAGES } from "./runtime-packages.js";
import {
  GENERATED_TOOLCHAIN_FILES,
  readToolchainPins,
  renderSkillManifestSchema,
  renderToolchainClaudeMd,
  renderToolchainPaths,
  renderToolchainPyproject,
} from "./toolchain-codegen.js";
import { SKILL_EFFECTS, SkillManifestSchema } from "./types.js";

describe("the generated skills repo toolchain", () => {
  it.each([
    [
      GENERATED_TOOLCHAIN_FILES.pyproject,
      () => renderToolchainPyproject(readToolchainPins(repoRoot())),
    ],
    [GENERATED_TOOLCHAIN_FILES.claudeMd, renderToolchainClaudeMd],
    [GENERATED_TOOLCHAIN_FILES.manifestSchema, renderSkillManifestSchema],
    [GENERATED_TOOLCHAIN_FILES.paths, renderToolchainPaths],
  ])(
    "%s matches its sources; run `pnpm --filter cogmo codegen:toolchain` when it does not",
    (path, render) => {
      expect(readFileSync(join(repoRoot(), path), "utf8")).toBe(render());
    },
  );

  it("states the register-time gates' rules in CLAUDE.md", () => {
    const claudeMd = renderToolchainClaudeMd();
    expect(claudeMd).toContain("At most 1000 lines and 120000 characters");
    expect(claudeMd).toContain("one undecorated `async def run` directly at module level");
    expect(claudeMd).toContain("exactly two parameters");
    expect(claudeMd).toContain("No code built at run time");
  });

  it("lists the five root entries", () => {
    expect(renderToolchainPaths()).toBe("pyproject.toml\nuv.lock\nCLAUDE.md\n.gitignore\n.cogmo\n");
  });
});

describe("readToolchainPins", () => {
  it("reads the image's uv, Python minor and exact Python version", () => {
    const root = repoRoot();
    const bake = readFileSync(join(root, "docker-bake.hcl"), "utf8");
    const python = readFileSync(
      join(root, "packages/skills-runtime/.python-version"),
      "utf8",
    ).trim();
    const dockerfile = readFileSync(join(root, "images/skills/Dockerfile"), "utf8");
    const pins = readToolchainPins(root);

    expect(bake).toContain(`variable "UV_VERSION" {\n  default = "${pins.uvVersion}"`);
    expect(pins.pythonMinor).toBe(python);
    expect(pins.pythonVersion).toMatch(new RegExp(`^${python.replace(".", "\\.")}\\.\\d+$`));
    const finalFrom = dockerfile
      .split("\n")
      .filter((line) => line.startsWith("FROM "))
      .at(-1);
    expect(finalFrom).toContain(`python:${pins.pythonVersion}-slim`);
  });

  /** A repo root holding only what `readToolchainPins` reads, with `finalFrom` last. */
  function fakeRoot(finalFrom: string): string {
    const root = mkdtempSync(join(tmpdir(), "toolchain-pins-"));
    mkdirSync(join(root, "packages/skills-runtime"), { recursive: true });
    mkdirSync(join(root, "images/skills"), { recursive: true });
    writeFileSync(
      join(root, "docker-bake.hcl"),
      'variable "UV_VERSION" {\n  default = "9.8.7"\n}\n',
    );
    writeFileSync(join(root, "packages/skills-runtime/.python-version"), "3.99\n");
    writeFileSync(
      join(root, "images/skills/Dockerfile"),
      `FROM mirror.gcr.io/library/python:3.99.1-slim AS builder\nRUN true\n${finalFrom}\n`,
    );
    return root;
  }

  it("takes the exact version from the Dockerfile's final FROM", () => {
    const root = fakeRoot("FROM mirror.gcr.io/library/python:3.99.7-slim@sha256:abc");
    try {
      expect(readToolchainPins(root)).toEqual({
        uvVersion: "9.8.7",
        pythonMinor: "3.99",
        pythonVersion: "3.99.7",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails naming the Dockerfile when its final FROM is not a python:<X.Y.Z>-slim image", () => {
    const root = fakeRoot("FROM builder AS runtime");
    try {
      expect(() => readToolchainPins(root)).toThrow(
        "images/skills/Dockerfile's final FROM names no python:<X.Y.Z>-slim image: FROM builder AS runtime",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when the Dockerfile's Python is not on .python-version's minor", () => {
    const root = fakeRoot("FROM mirror.gcr.io/library/python:3.98.2-slim");
    try {
      expect(() => readToolchainPins(root)).toThrow(
        "images/skills/Dockerfile's final FROM runs Python 3.98.2, not on .python-version's 3.99",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("renderToolchainPyproject", () => {
  const rendered = renderToolchainPyproject({
    uvVersion: "9.8.7",
    pythonMinor: "3.99",
    pythonVersion: "3.99.7",
  });

  it("opens with a plain generated header", () => {
    expect(rendered.startsWith("# Generated; do not edit.\n")).toBe(true);
  });

  it("pins uv, the Python minor and exact version, and the runtime's pydantic from its sources", () => {
    expect(rendered).toContain('required-version = "==9.8.7"');
    expect(rendered).toContain('requires-python = "==3.99.*"');
    expect(rendered).toContain('python-version = "3.99.7"\n');
    expect(rendered).toContain(`"pydantic==${RUNTIME_PACKAGES.pydantic}",`);
  });

  it("makes a plain compile write register's bytes, and puts .cogmo on the tools' search paths", () => {
    expect(rendered).toContain("[tool.uv.pip]\npython-version");
    expect(rendered).toContain("generate-hashes = true\nno-header = true");
    expect(rendered).toContain("package = false");
    expect(rendered).toContain(
      'select = ["E", "F", "B", "BLE", "S", "ASYNC", "PGH004", "RUF100", "RUF102"]',
    );
    expect(rendered).toContain('[tool.pyrefly]\nsearch-path = [".cogmo"]');
    expect(rendered).toContain('pythonpath = [".cogmo"]\nasyncio_mode = "auto"');
  });

  it("has ruff refuse a noqa that names no rule, and pyrefly honor only its own pragmas", () => {
    expect(rendered).toMatch(/^select = \[.*"PGH004".*\]$/m);
    expect(rendered).toContain('enabled-ignores = ["pyrefly"]');
  });

  it("makes a suppression that suppresses nothing a finding of ruff's and pyrefly's", () => {
    expect(rendered).toMatch(/^select = \[.*"RUF100", "RUF102".*\]$/m);
    expect(rendered).toContain("[tool.pyrefly.errors]\nunused-ignore = true\n");
  });

  it("keeps pyrefly's report to errors", () => {
    expect(rendered).toMatch(/^\[tool\.pyrefly\]\n(?:.+\n)*min-severity = "error"$/m);
  });
});

describe("renderToolchainClaudeMd", () => {
  const rendered = renderToolchainClaudeMd();

  it("opens with a plain generated header", () => {
    expect(rendered.startsWith("<!-- Generated; do not edit. -->\n")).toBe(true);
  });

  it("says a skill directory holds only its files and its test imports the skill by its module name", () => {
    expect(rendered).toContain(
      "Nothing else goes in it, so no `__init__.py`: a skill directory is no package. `test_skill.py` imports the skill by its module name, `from skill import run`, with `Input` and `Output` when it has them (`from skill import Input, Output, run`), never relatively.",
    );
  });

  it("names the checks that must pass, in verify's order", () => {
    expect(rendered).toContain(
      "## Checks\n\nCogmo runs `uv run --locked --group dev .cogmo/verify` on the finished branch, with no network. It checks each skill changed since the commit the branch was cut from, in this order: the suppression rule below, ruff, `ruff format --check`, pyrefly and pytest. All must pass.\n",
    );
  });

  it("tells an author with no shell what Cogmo does before the checks", () => {
    expect(rendered).toContain("Cogmo formats `skill.py` and `test_skill.py`");
    expect(rendered).toContain(
      "one the branch started with returns to that version, any other is deleted. To delete or restore a file, empty it.",
    );
    expect(rendered).toContain("Cogmo writes `requirements.lock` from that list");
  });

  it("states the suppression rule, with the cap the toolchain's rule applies", () => {
    const rule = readFileSync(
      join(repoRoot(), "packages/skills-runtime/toolchain/.cogmo/suppressions.py"),
      "utf8",
    );
    const cap = /^MAX_SUPPRESSIONS = (\d+)$/m.exec(rule)?.[1];
    expect(cap).toBeDefined();
    expect(rendered).toContain(`and more than ${cap} in a file`);
    expect(rendered).toContain("`# noqa: <code>` or `# ruff: ignore[<code>]` for ruff");
    expect(rendered).toContain("pyrefly ignores `# type: ignore`");
    expect(rendered).toContain("One that suppresses nothing, or names no rule the tool knows");
  });

  it("states test_skill.py's bound, imports and suite cap, from the rules register applies", () => {
    const imports = readFileSync(
      join(repoRoot(), "packages/skills-runtime/toolchain/.cogmo/imports.py"),
      "utf8",
    );
    const roots = (name: string) =>
      [
        ...(new RegExp(`^${name} = \\(([^)]*)\\)$`, "m").exec(imports)?.[1] ?? "").matchAll(
          /"(\w+)"/g,
        ),
      ].map(([, root]) => `\`${root}\``);
    const runner = readFileSync(
      join(repoRoot(), "packages/skills-runtime/src/cogmo_skills_runtime/skill_tests.py"),
      "utf8",
    );
    const cap = /^SUITE_TIMEOUT_S = (\d+)$/m.exec(runner)?.[1];
    const runtime = roots("RUNTIME_ROOTS");
    const tests = roots("TEST_ROOTS");
    expect(runtime).toHaveLength(3);
    expect(tests).toHaveLength(3);
    expect(cap).toBeDefined();

    expect(rendered).toContain(
      `## test_skill.py\n\nRegister checks \`test_skill.py\` as it checks \`skill.py\`: at most 1000 lines and 120000 characters, and the checks below. Besides what \`skill.py\` may import, the standard library, ${runtime.join(", ")} and the modules a declared dependency installs, it may import ${tests.slice(0, -1).join(", ")} and ${tests.at(-1)}. The frontmatter declares no test-only dependency, so a test mocks \`ctx\`. No suite reaches a real host, so a test that needs a real answer fails. Register also runs the suite, on CPython whatever the skill's tier, within ${cap} s: one that runs longer passes \`.cogmo/verify\` and is refused.\n`,
    );
  });

  it("says only skill.py's suppressions are recorded on the deploy", () => {
    expect(rendered).toContain("records each suppression in `skill.py` on the deploy for review.");
  });

  it("states the formatter pragmas register refuses", () => {
    const pragmas = ["# fmt: off", "# fmt: on", "# fmt: skip", "# yapf: disable", "# yapf: enable"];
    expect(rendered).toContain(
      `the formatter's (${pragmas.map((pragma) => `\`${pragma}\``).join(", ")})`,
    );
  });

  it("names every frontmatter field and every effect", () => {
    for (const field of Object.keys(SkillManifestSchema.in.shape)) {
      expect(rendered).toContain(`- \`${field}\``);
    }
    for (const effect of SKILL_EFFECTS) expect(rendered).toContain(`- \`${effect}\``);
  });

  it("marks the fields an author must write", () => {
    expect(rendered).toContain("- `name` (required)");
    expect(rendered).toContain("- `tier` (required): one of `wasm`, `container`.");
    expect(rendered).toContain("- `effects`: a list of effects; default `[]`.");
  });

  it("states SkillError, the idempotency key, the read-only entries and whose packages pyproject.toml holds", () => {
    expect(rendered).toContain("`SkillError(kind, message)`");
    expect(rendered).toContain(
      'Pass `ctx.run()["key"]` as the `Idempotency-Key` header of a write request, which `ctx.http` does not add itself',
    );
    expect(rendered).toContain("appends to the key a fixed suffix of each one's own");
    expect(rendered).toContain(
      "Cogmo owns `pyproject.toml`, `uv.lock`, `CLAUDE.md`, `.gitignore` and `.cogmo/`",
    );
    expect(rendered).toContain("Do not add a dependency to `pyproject.toml`");
  });
});

describe("renderSkillManifestSchema", () => {
  it("is the JSON Schema of what an author writes", () => {
    const document: unknown = JSON.parse(renderSkillManifestSchema());

    expect(document).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "SKILL.md frontmatter",
      type: "object",
      required: ["name", "description", "tier"],
      properties: { effects: { items: { enum: [...SKILL_EFFECTS] } } },
    });
  });

  it("says which ports a network entry stands for", () => {
    expect(renderSkillManifestSchema()).toContain("An entry stands for ports 80 and 443");
  });

  it("takes a network entry in either case, as the manifest does", () => {
    const { pattern } = z
      .object({
        properties: z.object({
          network: z.object({
            properties: z.object({ allow: z.object({ items: z.object({ pattern: z.string() }) }) }),
          }),
        }),
      })
      .parse(JSON.parse(renderSkillManifestSchema())).properties.network.properties.allow.items;

    expect("*.API.example.com:8443").toMatch(new RegExp(pattern));
    expect("localhost").not.toMatch(new RegExp(pattern));
    // Python's `\d`, unlike JavaScript's, takes the digits of every script.
    expect(pattern).not.toContain("\\d");
  });
});
