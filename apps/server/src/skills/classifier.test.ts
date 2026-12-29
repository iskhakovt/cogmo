import { afterEach, describe, expect, it } from "vitest";
import type { SkillsCapabilities } from "./capabilities.js";
import { BUILD_CAPABILITIES } from "./capabilities.js";
import {
  AST_CLASSIFIER_VERSION,
  classifyManifest,
  classifyManifestStub,
  STUB_CLASSIFIER_VERSION,
} from "./classifier.js";
import { __resetParserForTests, __setWasmPathForTests } from "./python-parser.js";
import type { SkillRiskReason } from "./risk-reasons.js";
import type { SkillEffect, SkillManifest } from "./types.js";

/** The reasons `BUILD_CAPABILITIES` adds when the table would return `auto`. */
const CAP_REASONS: SkillRiskReason[] = ["no_review_panel"];

const ALL_CAPABILITIES: SkillsCapabilities = {
  wasmHardened: true,
  reviewPanel: true,
  wasmMemoryBounded: false,
  egressListener: false,
  bindingsSubstituted: false,
};

function makeManifest(overrides: Partial<SkillManifest> = {}): SkillManifest {
  return {
    name: "test",
    description: "a test skill that exists for classifier tests",
    tier: "wasm",
    triggers: ["manual"],
    inputs: { type: "object", properties: {} },
    effects: [],
    secrets: [],
    dependencies: [],
    cost_per_call_usd: 0,
    ...overrides,
  } satisfies SkillManifest;
}

const NOOP_BODY = `
async def run(inputs, ctx):
    return {"ok": True}
`;

/**
 * Live path — the AST classifier on top of the stub. Tests here run
 * the real tree-sitter parse against small fixture bodies; behaviours
 * specific to AST detection (undeclared-effect rejection, auto
 * promotion) are pinned in `ast-classifier.test.ts`.
 */
describe("classifyManifest (live AST path)", () => {
  it("stamps the AST classifier version when AST runs successfully", async () => {
    const log = await classifyManifest(makeManifest(), NOOP_BODY, BUILD_CAPABILITIES);
    expect(log.classifier_version).toBe(AST_CLASSIFIER_VERSION);
  });

  it("caps empty-effects + harmless body at notify under the build's capabilities", async () => {
    const log = await classifyManifest(makeManifest(), NOOP_BODY, BUILD_CAPABILITIES);
    expect(log.risk_tier).toBe("notify");
    expect(log.reasons).toEqual(CAP_REASONS);
  });

  it("promotes empty-effects + harmless body to auto once both capabilities are set", async () => {
    const log = await classifyManifest(makeManifest(), NOOP_BODY, ALL_CAPABILITIES);
    expect(log.risk_tier).toBe("auto");
    expect(log.reasons).toEqual([]);
  });

  it("non-trivial declared effect at wasm tier stays notify", async () => {
    const log = await classifyManifest(
      makeManifest({ tier: "wasm", effects: ["reads_memory"] }),
      NOOP_BODY,
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("notify");
  });

  it("container tier still forces approve regardless of body", async () => {
    const log = await classifyManifest(
      makeManifest({ tier: "container" }),
      NOOP_BODY,
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("approve");
  });
});

// Dependency-tier gating runs through both classifier paths, which share
// `computeRiskTier` over `manifest.dependencies`. One block ensures both
// paths agree on the approve-list / unknown-dep / PEP 503
// normalisation contract. Under the build's capabilities both land
// harmless inputs at `notify`: the AST path through the wasm cap, the
// stub because it cannot prove a body read-only.
describe.each([
  {
    label: "AST path",
    classify: (m: SkillManifest) => classifyManifest(m, NOOP_BODY, BUILD_CAPABILITIES),
  },
  {
    label: "stub fallback",
    classify: (m: SkillManifest) => Promise.resolve(classifyManifestStub(m, BUILD_CAPABILITIES)),
  },
])("dependencies — $label", ({ classify }) => {
  it("allowlisted deps land at notify with no dependency reason", async () => {
    const log = await classify(
      makeManifest({ dependencies: ["httpx==0.27.0", "pydantic==2.5.3"] }),
    );
    expect(log.risk_tier).toBe("notify");
    expect(log.reasons).toEqual(CAP_REASONS);
    expect(log.declared_dependencies).toEqual(["httpx==0.27.0", "pydantic==2.5.3"]);
  });

  it("unknown deps bump to notify", async () => {
    const log = await classify(makeManifest({ dependencies: ["some-obscure-pkg==1.0.0"] }));
    expect(log.risk_tier).toBe("notify");
    expect(log.reasons).toEqual(["unlisted_dependency"]);
  });

  it.each([
    ["boto3==1.34.0", "cloud SDK"],
    ["paramiko==3.4.0", "remote execution"],
    ["stripe==9.0.0", "financial"],
    ["sendgrid==6.11.0", "external mail"],
  ])("approve-list dep %s forces approve", async (dep) => {
    const log = await classify(makeManifest({ dependencies: [dep] }));
    expect(log.risk_tier).toBe("approve");
  });

  it("normalises PEP 503 names (case differences canonicalise)", async () => {
    const log = await classify(makeManifest({ dependencies: ["Boto3==1.34.0"] }));
    expect(log.risk_tier).toBe("approve");
  });

  it.each([
    ["python-telegram-bot==21.0.0", "canonical form"],
    ["python_telegram_bot==21.0.0", "underscore separators"],
    ["python.telegram.bot==21.0.0", "dot separators"],
    ["python--telegram--bot==21.0.0", "double-dash runs"],
    ["python-_-telegram-_-bot==21.0.0", "mixed run separators"],
    ["Python_Telegram-Bot==21.0.0", "mixed case + separators"],
  ])("collapses PEP 503 separator runs (%s)", async (dep) => {
    const log = await classify(makeManifest({ dependencies: [dep] }));
    expect(log.risk_tier).toBe("approve");
  });

  it("worst category wins across deps (one approve-list dep dominates)", async () => {
    const log = await classify(
      makeManifest({ dependencies: ["httpx==0.27.0", "paramiko==3.4.0"] }),
    );
    expect(log.risk_tier).toBe("approve");
  });
});

/**
 * Fallback path — declaration-only stub used when the AST parser load
 * or walk throws. Identical to the pre-AST classifier, kept for
 * audit-log compatibility and exercised explicitly here so a
 * regression in stub behaviour shows up at this test file (where
 * it's most readable) rather than via the AST tests.
 */
describe("classifyManifestStub (fallback)", () => {
  it("stamps the stub classifier version", () => {
    const log = classifyManifestStub(makeManifest(), BUILD_CAPABILITIES);
    expect(log.classifier_version).toBe(STUB_CLASSIFIER_VERSION);
  });

  it("defaults harmless wasm-tier skills to notify", () => {
    const log = classifyManifestStub(
      makeManifest({ tier: "wasm", effects: ["reads_memory"], secrets: [] }),
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("notify");
  });

  it.each<SkillEffect>([
    "deletes_external",
    "sends_email",
    "sends_message",
    "posts_public",
    "financial",
    "spawns_subprocess",
    "writes_filesystem",
  ])("promotes %s to approve tier", (effect) => {
    const log = classifyManifestStub(makeManifest({ effects: [effect] }), BUILD_CAPABILITIES);
    expect(log.risk_tier).toBe("approve");
  });

  it("does NOT promote benign effects (reads_memory, writes_memory) to approve", () => {
    const log = classifyManifestStub(
      makeManifest({ effects: ["reads_memory", "writes_memory", "reads_user_data"] }),
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("notify");
  });

  it("promotes container-tier skills to approve regardless of effects", () => {
    const log = classifyManifestStub(makeManifest({ tier: "container" }), BUILD_CAPABILITIES);
    expect(log.risk_tier).toBe("approve");
  });

  it("promotes 3+ secrets to approve (broad permissions)", () => {
    const log = classifyManifestStub(
      makeManifest({ secrets: ["a", "b", "c"] }),
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("approve");
  });

  it("keeps 2 secrets at notify (under threshold)", () => {
    const log = classifyManifestStub(makeManifest({ secrets: ["a", "b"] }), BUILD_CAPABILITIES);
    expect(log.risk_tier).toBe("notify");
  });

  it("auto tier is unreachable in the stub", () => {
    const log = classifyManifestStub(makeManifest(), BUILD_CAPABILITIES);
    expect(log.risk_tier).not.toBe("auto");
  });

  it("records declared secrets by name", () => {
    const log = classifyManifestStub(
      makeManifest({
        secrets: [
          "plain_name",
          { name: "object_form", binding: { destination: "https://x", substitute: "url" } },
        ],
      }),
      BUILD_CAPABILITIES,
    );
    expect(log.declared_secrets).toEqual(["plain_name", "object_form"]);
  });
});

/**
 * Operational safety net: when the AST parser load throws (broken
 * WASM at runtime, missing vendor file in some pathological deploy,
 * etc.), the classifier MUST fall back to the declaration-only stub
 * rather than crashing the register flow. The fallback is what keeps
 * the deploy pipeline available when the lint path silently breaks.
 */
describe("classifyManifest — fallback when AST parser is unloadable", () => {
  afterEach(() => {
    // Restore the production WASM path so other tests in this file
    // (and elsewhere in the suite) get the live AST classifier.
    __setWasmPathForTests(null);
    __resetParserForTests();
  });

  it("falls back to the stub + stamps STUB_CLASSIFIER_VERSION when WASM path is missing", async () => {
    __setWasmPathForTests("/tmp/cogmo-nonexistent-wasm-path-xxxxxxxxxxxx.wasm");
    __resetParserForTests();

    // Manifest declares a destructive effect → stub returns approve.
    // (The AST path would also return approve, but with a different
    // classifier_version and no validation_errors yet — the proof
    // here is that classifier_version says we took the stub branch.)
    const log = await classifyManifest(
      makeManifest({ effects: ["sends_email"] }),
      "async def run(inputs, ctx):\n    return {}\n",
      BUILD_CAPABILITIES,
    );
    expect(log.classifier_version).toBe(STUB_CLASSIFIER_VERSION);
    expect(log.risk_tier).toBe("approve");
    expect(log.detected_effects).toEqual([]);
    expect(log.validation_errors).toEqual([]);
  });

  it("fallback preserves the stub's harmless-skill behavior (notify, never auto)", async () => {
    __setWasmPathForTests("/tmp/cogmo-nonexistent-wasm-path-yyyyyyyyyyyy.wasm");
    __resetParserForTests();

    // No declared effects, harmless body — with both capabilities set
    // the AST path promotes this to auto. Under the stub fallback, auto
    // is unreachable (the stub can't *prove* read-only) so it stays at
    // notify, which proves we didn't take the AST path.
    const log = await classifyManifest(
      makeManifest(),
      "async def run(inputs, ctx):\n    return {}\n",
      ALL_CAPABILITIES,
    );
    expect(log.classifier_version).toBe(STUB_CLASSIFIER_VERSION);
    expect(log.risk_tier).toBe("notify");
  });
});

describe("classifyManifestStub — secrets alongside network", () => {
  it("forces approve for one secret alongside a network allowlist", () => {
    // The stub is the degraded path, and `notify` deploys live — so the
    // fallback must not be the looser of the two classifiers on the one
    // combination the AST path refuses outright.
    const log = classifyManifestStub(
      makeManifest({ secrets: ["api_key"], network: { allow: ["api.example.com"] } }),
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("approve");
  });

  it("leaves a network allowlist with no secrets at notify", () => {
    const log = classifyManifestStub(
      makeManifest({ network: { allow: ["api.example.com"] } }),
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("notify");
  });

  it("leaves a secret with no network at notify", () => {
    const log = classifyManifestStub(makeManifest({ secrets: ["api_key"] }), BUILD_CAPABILITIES);
    expect(log.risk_tier).toBe("notify");
  });
});

describe("classifyManifestStub — reasons and capabilities", () => {
  it("records every reason its declarations raise", () => {
    const log = classifyManifestStub(
      makeManifest({ tier: "container", dependencies: ["some-obscure-pkg==1.0.0"] }),
      BUILD_CAPABILITIES,
    );
    expect(log.risk_tier).toBe("approve");
    expect(log.reasons).toEqual(["container_tier", "unlisted_dependency"]);
  });

  it("records the network pairing and the declared allowlist", () => {
    const log = classifyManifestStub(
      makeManifest({ secrets: ["api_key"], network: { allow: ["api.example.com"] } }),
      BUILD_CAPABILITIES,
    );
    expect(log.reasons).toEqual(["secrets_with_network"]);
    expect(log.declared_network).toEqual(["api.example.com"]);
  });

  it("stamps the capability flags it read", () => {
    const log = classifyManifestStub(makeManifest(), ALL_CAPABILITIES);
    expect(log.capabilities).toEqual(ALL_CAPABILITIES);
    expect(log.declared_network).toBeNull();
  });

  it("stays at notify with both capabilities set, where the AST path reaches auto", () => {
    const log = classifyManifestStub(makeManifest(), ALL_CAPABILITIES);
    expect(log.risk_tier).toBe("notify");
    expect(log.reasons).toEqual(["classifier_fallback"]);
  });
});

describe("classifyManifest — rollback's ctx-row provenance", () => {
  it("records effects only ctx rows detect, and counts them in the tier, without rejecting", async () => {
    const log = await classifyManifest(
      makeManifest(),
      'async def run(inputs, ctx):\n    await ctx.files.write("n.md", "x")\n    await ctx.memory.recall("q")\n',
      BUILD_CAPABILITIES,
    );
    expect(log.classifier_version).toBe(AST_CLASSIFIER_VERSION);
    expect(log.detected_effects).toEqual(["reads_memory", "writes_filesystem"]);
    expect(log.validation_errors).toEqual([]);
    expect(log.risk_tier).toBe("approve");
    expect(log.reasons).toEqual(["approve_gating_effect", "declared_effect"]);
  });

  it("rejects an undeclared effect a row other than a ctx row also detects, naming only that row", async () => {
    const log = await classifyManifest(
      makeManifest(),
      'import shutil\n\n\nasync def run(inputs, ctx):\n    await ctx.files.write("n.md", "x")\n    shutil.rmtree("d")\n',
      BUILD_CAPABILITIES,
    );
    expect(log.detected_effects).toEqual(["writes_filesystem"]);
    expect(log.validation_errors).toEqual([
      "undeclared effect 'writes_filesystem' — code uses shutil.rmtree but manifest does not declare it",
    ]);
  });
});
