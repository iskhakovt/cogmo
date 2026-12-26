import { describe, expect, it } from "vitest";
import { z } from "zod";
import { expectDefined } from "../test/assertions.js";
import {
  ClassifierLogSchema,
  SKILL_EFFECTS,
  SkillDependencySchema,
  SkillEffectsSchema,
  SkillIoSchema,
  SkillManifestSchema,
} from "./types.js";

const MIN_MANIFEST = {
  name: "valid-name",
  description: "a description longer than ten chars",
  tier: "wasm" as const,
  inputs: { type: "object", properties: {} },
};

describe("SkillEffectsSchema", () => {
  it.each(SKILL_EFFECTS)("accepts the %s effect", (effect) => {
    expect(SkillEffectsSchema.parse([effect])).toEqual([effect]);
  });

  it("accepts empty array", () => {
    expect(SkillEffectsSchema.parse([])).toEqual([]);
  });

  it("accepts multiple effects", () => {
    const r = SkillEffectsSchema.parse(["reads_memory", "writes_memory"]);
    expect(r).toEqual(["reads_memory", "writes_memory"]);
  });

  it("rejects unknown effect strings", () => {
    expect(() => SkillEffectsSchema.parse(["not_an_effect"])).toThrow();
  });

  it("rejects non-array", () => {
    expect(() => SkillEffectsSchema.parse("reads_memory")).toThrow();
    expect(() => SkillEffectsSchema.parse(null)).toThrow();
    expect(() => SkillEffectsSchema.parse({ effects: ["reads_memory"] })).toThrow();
  });

  it("accepts duplicates (no de-dup)", () => {
    // Documented behavior — Zod doesn't dedupe arrays. If we ever want to,
    // this test pins the current contract so the change is intentional.
    const r = SkillEffectsSchema.parse(["reads_memory", "reads_memory"]);
    expect(r).toEqual(["reads_memory", "reads_memory"]);
  });
});

describe("SkillIoSchema", () => {
  it("accepts a JSON-Schema-shaped object", () => {
    const schema = {
      type: "object",
      properties: { x: { type: "integer" } },
      required: ["x"],
    };
    expect(SkillIoSchema.parse(schema)).toEqual(schema);
  });

  it("accepts an empty object", () => {
    expect(SkillIoSchema.parse({})).toEqual({});
  });

  it("rejects non-objects", () => {
    expect(() => SkillIoSchema.parse([])).toThrow();
    expect(() => SkillIoSchema.parse("schema")).toThrow();
    expect(() => SkillIoSchema.parse(null)).toThrow();
    expect(() => SkillIoSchema.parse(42)).toThrow();
  });
});

/** Pins the manifest grammar accepts. */
const VALID_PINS = [
  "httpx==0.27.0",
  "google-api-python-client==2.108.0",
  "Python_Telegram-Bot==21.0.0",
  "My.Pkg_Name==1.0",
  "pywin32==306",
  "z==0",
  "regex==2026.3.32",
  "reset-scheme==1!2.0.0",
  "alpha==1.0.0rc1",
  "pkg==1.0a1",
  "pkg==1.0b2",
  "beta==2.0.0.post1",
  "python-dateutil==2.9.0.post0",
  "typing-extensions==4.14.1.dev3",
  "gamma==3.0+local",
  "torch==2.4.1+cpu",
  "pkg==1!1.0rc1.post2.dev3+ubuntu.1",
  "pkg==v1.0",
  "pkg==1.0-1",
  "pkg==1.0-rc.1",
  "pkg==1.0_alpha1",
  "pkg==1.0.preview",
  "pkg==1.0rev2",
  "pkg==1.0dev",
  "pkg==1.0+Local-7_x",
  "pkg==1.0RC1",
  "pkg==V1.0",
  "pkg==1.0.POST1",
  "pkg==1.0.Dev1",
  "pkg==1.0Alpha2.Rev3",
];

describe("ClassifierLogSchema", () => {
  const STUB = {
    classifier_version: "stub-0",
    risk_tier: "notify" as const,
    declared_effects: [],
    detected_effects: [],
    declared_secrets: [],
    declared_dependencies: [],
    validation_errors: [],
    reasons: ["wasm_unhardened" as const],
    declared_network: null,
    toolchain_version: null,
    suppressions: [],
    tests: null,
  };

  it("round-trips a stub log", () => {
    expect(ClassifierLogSchema.parse(STUB)).toEqual(STUB);
  });

  it.each(VALID_PINS)("round-trips the manifest pin %s", (pin) => {
    const log = { ...STUB, declared_dependencies: [pin] };
    expect(ClassifierLogSchema.parse(log)).toEqual(log);
  });

  it("reads a stored pin the manifest grammar refuses", () => {
    const log = { ...STUB, declared_dependencies: ["httpx==..", "pkg==1!a"] };
    expect(ClassifierLogSchema.parse(log)).toEqual(log);
    expect(
      SkillManifestSchema.safeParse({ ...MIN_MANIFEST, dependencies: ["httpx==.."] }).success,
    ).toBe(false);
  });

  it("round-trips the capability flags and a declared allowlist", () => {
    const log = {
      ...STUB,
      declared_network: ["api.example.com"],
      capabilities: {
        wasmHardened: false,
        reviewPanel: true,
        wasmMemoryBounded: false,
        egressListener: false,
        bindingsSubstituted: false,
      },
    };
    expect(ClassifierLogSchema.parse(log)).toEqual(log);
  });

  it("fills the defaults on a log written before reasons were recorded", () => {
    const { reasons: _reasons, declared_network: _network, ...legacy } = STUB;
    const parsed = ClassifierLogSchema.parse(legacy);
    expect(parsed.reasons).toEqual([]);
    expect(parsed.declared_network).toBeNull();
    expect(parsed.capabilities).toBeUndefined();
  });

  it("round-trips the toolchain version register's CPython checks ran", () => {
    const log = { ...STUB, toolchain_version: "2.17.0" };
    expect(ClassifierLogSchema.parse(JSON.parse(JSON.stringify(log)))).toEqual(log);
  });

  it("reads a log written before the CPython checks as having run none", () => {
    const { toolchain_version: _version, ...legacy } = STUB;
    expect(ClassifierLogSchema.parse(legacy).toolchain_version).toBeNull();
  });

  it("rejects an empty toolchain version", () => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, toolchain_version: "" })).toThrow();
  });

  it("round-trips the suppressions register's CPython checks accepted", () => {
    const log = {
      ...STUB,
      suppressions: [
        { tool: "ruff", code: "S603", line: 12 },
        { tool: "pyrefly", code: "bad-return", line: 30 },
      ],
    };
    expect(ClassifierLogSchema.parse(JSON.parse(JSON.stringify(log)))).toEqual(log);
  });

  it("reads a log written before the checks recorded suppressions as carrying none", () => {
    const { suppressions: _suppressions, ...legacy } = STUB;
    expect(ClassifierLogSchema.parse(legacy).suppressions).toEqual([]);
  });

  it.each([
    { tool: "mypy", code: "misc", line: 1 },
    { tool: "ruff", code: "", line: 1 },
    { tool: "ruff", code: "S603", line: 0 },
  ])("rejects a suppression that is not one: %o", (suppression) => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, suppressions: [suppression] })).toThrow();
  });

  // Every reason a stored row can hold: nothing writes `wasm_tier_held` or
  // `no_offline_session`.
  it.each([
    { kind: "passed", count: 3 },
    ...[
      "no_sandbox",
      "no_test_file",
      "tip_is_main",
      "wasm_tier_held",
      "no_offline_session",
      "no_shared_venv",
      "image_lacks_runner",
      "rollback",
    ].map((reason) => ({ kind: "not_run", reason })),
  ])("round-trips the tests record %o", (tests) => {
    const log = { ...STUB, tests };
    expect(ClassifierLogSchema.parse(JSON.parse(JSON.stringify(log)))).toEqual(log);
  });

  it("reads a log written before the tests as not recording them", () => {
    const { tests: _tests, ...legacy } = STUB;
    expect(ClassifierLogSchema.parse(legacy).tests).toBeNull();
  });

  it.each([
    { kind: "passed", count: 0 },
    { kind: "passed", count: 1.5 },
    { kind: "not_run", reason: "flaky" },
    { kind: "failed", findings: [] },
  ])("rejects a tests record that is not one: %o", (tests) => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, tests })).toThrow();
  });

  it("reads a row written under the tier1/tier2 names as the wasm/container names", () => {
    const legacy = {
      ...STUB,
      reasons: ["tier1_unhardened", "tier2_unenforced", "tier2_shared_worker", "first_deploy"],
      capabilities: { tier1Hardened: true, reviewPanel: false, tier1MemoryBounded: true },
    };
    const parsed = ClassifierLogSchema.parse(legacy);
    expect(parsed.reasons).toEqual([
      "wasm_unhardened",
      "container_unenforced",
      "container_shared_worker",
      "first_deploy",
    ]);
    expect(parsed.capabilities).toEqual({
      wasmHardened: true,
      reviewPanel: false,
      wasmMemoryBounded: true,
      egressListener: false,
      bindingsSubstituted: false,
    });
  });

  it("round-trips a row written under the wasm/container names", () => {
    const log = {
      ...STUB,
      reasons: [
        "wasm_unhardened" as const,
        "container_unenforced" as const,
        "container_shared_worker" as const,
      ],
      capabilities: {
        wasmHardened: true,
        reviewPanel: false,
        wasmMemoryBounded: true,
        egressListener: true,
        bindingsSubstituted: false,
      },
    };
    const parsed = ClassifierLogSchema.parse(log);
    expect(parsed).toEqual(log);
    expect(ClassifierLogSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(log);
  });

  it("rejects a reason outside SKILL_RISK_REASONS", () => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, reasons: ["vibes"] })).toThrow();
  });

  it.each([
    "classifier_version",
    "risk_tier",
    "declared_effects",
    "detected_effects",
    "declared_secrets",
    "validation_errors",
  ] as const)("rejects when %s is missing", (field) => {
    const { [field]: _omit, ...rest } = STUB;
    expect(() => ClassifierLogSchema.parse(rest)).toThrow();
  });

  it("rejects unknown risk_tier", () => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, risk_tier: "danger" })).toThrow();
  });

  it("rejects empty classifier_version", () => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, classifier_version: "" })).toThrow();
  });

  it("rejects unknown effect inside declared/detected", () => {
    expect(() => ClassifierLogSchema.parse({ ...STUB, declared_effects: ["foo"] })).toThrow();
    expect(() => ClassifierLogSchema.parse({ ...STUB, detected_effects: ["foo"] })).toThrow();
  });
});

describe("SkillManifestSchema cross-field rules", () => {
  it("triggers: [cron] without schedule rejects", () => {
    expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, triggers: ["cron"] })).toThrow();
  });

  it("triggers: [cron] with schedule accepts", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      triggers: ["cron"],
      schedule: "0 9 * * *",
    });
    expect(r.triggers).toEqual(["cron"]);
    expect(r.schedule).toBe("0 9 * * *");
  });

  it("triggers: [manual] without schedule accepts", () => {
    const r = SkillManifestSchema.parse(MIN_MANIFEST);
    expect(r.triggers).toEqual(["manual"]);
    expect(r.schedule).toBeUndefined();
  });

  it("tier:wasm + isolation:subinterpreter silently drops isolation", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      isolation: "subinterpreter",
    });
    expect(r.isolation).toBeUndefined();
  });

  it("tier:wasm + isolation:recycle also silently drops", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      isolation: "recycle",
    });
    expect(r.isolation).toBeUndefined();
  });

  it("tier:container + isolation:subinterpreter preserved", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      tier: "container",
      isolation: "subinterpreter",
    });
    expect(r.isolation).toBe("subinterpreter");
  });

  it("tier:container with no isolation accepts (defaults undefined)", () => {
    const r = SkillManifestSchema.parse({ ...MIN_MANIFEST, tier: "container" });
    expect(r.isolation).toBeUndefined();
  });
});

describe("SkillManifestSchema name regex", () => {
  it.each(["a", "valid", "valid-name", "valid_name", "abc123", "a".repeat(64)])(
    "accepts %s",
    (name) => {
      expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, name })).not.toThrow();
    },
  );

  it.each(["", "1abc", "ABC", "Bad-Name", "a name", "a.b", "a/b", "a".repeat(65)])(
    "rejects %s",
    (name) => {
      expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, name })).toThrow();
    },
  );
});

describe("SkillDependencySchema", () => {
  const REJECTED = [
    "pkg==-",
    "pkg==..",
    "pkg==1!a",
    "pkg==",
    "pkg==abc",
    "pkg==1..0",
    "pkg==.1",
    "pkg==1.",
    "pkg==1.0-",
    "pkg==1.0+",
    "pkg==1.0+local.",
    "pkg==1.0rc1rc2",
    "pkg==1.0.dev1.post1",
    "pkg==1!",
    "pkg==!1.0",
    "pkg==1.0 ",
    "pkg==1.0RCX",
    "pkg==1.0.DEVX",
    "-pkg==1.0",
    "httpx>=0.27.0",
    "httpx[http2]==0.27.0",
    "httpx",
  ];
  const jsonPattern = z.toJSONSchema(SkillDependencySchema).pattern;

  it.each(VALID_PINS)("accepts %s", (dep) => {
    expect(SkillDependencySchema.safeParse(dep).success).toBe(true);
  });

  it.each(REJECTED)("rejects %s", (dep) => {
    expect(SkillDependencySchema.safeParse(dep).success).toBe(false);
  });

  it.each([
    ...VALID_PINS.map((d) => [d, true] as const),
    ...REJECTED.map((d) => [d, false] as const),
  ])("the JSON Schema pattern agrees on %s", (dep, accepted) => {
    expect(new RegExp(expectDefined(jsonPattern, "pattern")).test(dep)).toBe(accepted);
  });
});

describe("SkillManifestSchema description boundaries", () => {
  it("rejects under 10 chars", () => {
    expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, description: "short" })).toThrow();
  });

  it("accepts exactly 10 chars", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, description: "0123456789" }),
    ).not.toThrow();
  });

  it("accepts exactly 500 chars", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, description: "x".repeat(500) }),
    ).not.toThrow();
  });

  it("rejects 501 chars", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, description: "x".repeat(501) }),
    ).toThrow();
  });
});

describe("SkillManifestSchema cost / resources boundaries", () => {
  it("cost_per_call_usd negative rejected", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, cost_per_call_usd: -0.01 }),
    ).toThrow();
  });

  it("cost_per_call_usd zero accepted (default)", () => {
    const r = SkillManifestSchema.parse(MIN_MANIFEST);
    expect(r.cost_per_call_usd).toBe(0);
  });

  it("cost_per_call_usd positive accepted", () => {
    const r = SkillManifestSchema.parse({ ...MIN_MANIFEST, cost_per_call_usd: 0.01 });
    expect(r.cost_per_call_usd).toBe(0.01);
  });

  it("resources.memory_mb 2048 accepted, 2049 rejected", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { memory_mb: 2048 } }),
    ).not.toThrow();
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { memory_mb: 2049 } }),
    ).toThrow();
  });

  it("resources.wall_clock_s 600 accepted, 601 rejected", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { wall_clock_s: 600 } }),
    ).not.toThrow();
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { wall_clock_s: 601 } }),
    ).toThrow();
  });

  it("resources.cpu_shares 4 accepted, 5 rejected", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { cpu_shares: 4 } }),
    ).not.toThrow();
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { cpu_shares: 5 } }),
    ).toThrow();
  });

  it("resources.* zero or negative rejected", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { memory_mb: 0 } }),
    ).toThrow();
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { wall_clock_s: -1 } }),
    ).toThrow();
  });

  it("resources.* non-integer rejected", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, resources: { memory_mb: 1.5 } }),
    ).toThrow();
  });
});

describe("SkillManifestSchema secrets union form", () => {
  it("accepts bare-string secret", () => {
    const r = SkillManifestSchema.parse({ ...MIN_MANIFEST, secrets: ["foo"] });
    expect(r.secrets).toEqual(["foo"]);
  });

  it("accepts object-form secret with binding", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      secrets: [
        {
          name: "github_token",
          binding: { destination: "https://api.github.com/*" },
        },
      ],
    });
    expect((r.secrets[0] as { name: string }).name).toBe("github_token");
  });

  it("accepts object-form secret without binding", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, secrets: [{ name: "foo" }] }),
    ).not.toThrow();
  });

  it("accepts mixed string + object forms in same array", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      secrets: ["bare_secret", { name: "scoped", binding: { destination: "https://x.com/*" } }],
    });
    expect(r.secrets).toHaveLength(2);
  });

  it("accepts substitute: 'url' literal", () => {
    expect(() =>
      SkillManifestSchema.parse({
        ...MIN_MANIFEST,
        secrets: [
          {
            name: "tok",
            binding: { destination: "https://x.com/*", substitute: "url" },
          },
        ],
      }),
    ).not.toThrow();
  });

  it("accepts substitute: 'header:...' string", () => {
    expect(() =>
      SkillManifestSchema.parse({
        ...MIN_MANIFEST,
        secrets: [
          {
            name: "tok",
            binding: {
              destination: "https://x.com/*",
              substitute: "header:Authorization: Bearer {{value}}",
            },
          },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects substitute that's neither 'url' nor starts with 'header:'", () => {
    expect(() =>
      SkillManifestSchema.parse({
        ...MIN_MANIFEST,
        secrets: [
          {
            name: "tok",
            binding: { destination: "https://x.com/*", substitute: "body:foo" },
          },
        ],
      }),
    ).toThrow();
  });

  it("rejects bare-string secret with empty name", () => {
    expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, secrets: [""] })).toThrow();
  });

  it("refuses a bound secret declared twice, and takes a raw one that is", () => {
    const names = (binding: Record<string, string>) =>
      SkillManifestSchema.safeParse({
        ...MIN_MANIFEST,
        secrets: ["foo", { name: "foo", binding }],
      });
    const destination = "https://x.com/*";

    expect(names({ destination, location: "query", query: "k" }).error?.issues).toMatchObject([
      { path: ["secrets"], message: expect.stringContaining("'foo'") },
    ]);
    expect(names({ destination }).success).toBe(true);
  });

  it("accepts empty secrets array (default)", () => {
    const r = SkillManifestSchema.parse(MIN_MANIFEST);
    expect(r.secrets).toEqual([]);
  });
});

describe("SkillManifestSchema budget", () => {
  it("rejects zero or negative budget values", () => {
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, budget: { daily_usd: 0 } }),
    ).toThrow();
    expect(() =>
      SkillManifestSchema.parse({ ...MIN_MANIFEST, budget: { monthly_usd: -1 } }),
    ).toThrow();
  });

  it("accepts partial budget (only daily)", () => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      budget: { daily_usd: 1.0 },
    });
    expect(r.budget?.daily_usd).toBe(1.0);
    expect(r.budget?.monthly_usd).toBeUndefined();
  });
});

describe("SkillManifestSchema tier and triggers enums", () => {
  it("rejects unknown tier", () => {
    expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, tier: "microvm" })).toThrow();
  });

  it.each(["manual", "cron", "event"] as const)("accepts trigger %s", (trigger) => {
    const r = SkillManifestSchema.parse({
      ...MIN_MANIFEST,
      triggers: [trigger],
      ...(trigger === "cron" && { schedule: "* * * * *" }),
    });
    expect(r.triggers).toContain(trigger);
  });

  it("rejects unknown trigger", () => {
    expect(() => SkillManifestSchema.parse({ ...MIN_MANIFEST, triggers: ["webhook"] })).toThrow();
  });
});
