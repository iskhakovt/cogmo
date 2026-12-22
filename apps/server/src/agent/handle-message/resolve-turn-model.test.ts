import { describe, expect, it } from "vitest";
import { type CompactionPolicy, compactionPolicy } from "../context.js";
import { type FrozenLimits, freezeLimits, limitsPolicy } from "./resolve-turn-model.js";

/** A 1M-token window with a 128K output cap: a budget of 862,000. */
const LIMITS: FrozenLimits = {
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  contextWindowSource: "db",
  maxOutputTokensSource: "db",
  attachments: { requestBytes: 32_000_000, images: 100 },
  compaction: compactionPolicy(862_000),
};

describe("freezeLimits", () => {
  it("records the compaction policy of the budget its limits give", () => {
    const frozen = freezeLimits(
      "row-model",
      { attachmentLimits: () => ({ requestBytes: 32_000_000, images: 100 }) },
      { contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    );
    expect(frozen.compaction).toEqual(compactionPolicy(862_000));
  });
});

describe("limitsPolicy", () => {
  it("takes the frozen compaction policy", () => {
    const frozen: CompactionPolicy = {
      clearToolResults: { triggerTokens: 400_000, keep: 3, clearAtLeastTokens: 50_000 },
      summarizeAboveTokens: 700_000,
      truncateAboveTokens: 850_000,
      skipCountingBelowTokens: 600_000,
    };
    expect(limitsPolicy({ ...LIMITS, compaction: frozen }).compaction).toEqual(frozen);
  });
});
