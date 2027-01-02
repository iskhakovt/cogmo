/**
 * Rule consolidation — merges semantically similar learned rules.
 *
 * Triggered when the live learned rules pass the threshold (20). Loads
 * `correction` and `evolution` rows only, so it never touches an instruction
 * rule. An LLM groups similar rules and produces merged versions. Old rules
 * are atomically replaced via store.replaceRules(); a group a retirement
 * changed meanwhile is skipped.
 */

import * as R from "remeda";
import { z } from "zod";
import type { Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { chatTyped } from "../../llm/typed.js";
import { logger } from "../../logger.js";
import type { AgentStore, ExtractionRule } from "../store/index.js";
import { labelRules } from "./extraction-schema.js";
import { loadFireRuleScope, type RuleAccessStore } from "./rule-access.js";

// --- Consolidation schema ---

const MergeGroupSchema = z.object({
  originalIds: z.array(z.string()).min(2).describe("Labels of the rules to merge, e.g. R1"),
  mergedRule: z.string().describe("The consolidated rule text"),
  category: z
    .enum(["style", "domain", "memory"])
    .describe("Category of the merged rule (must match originals)"),
});

export const ConsolidationSchema = z.object({
  groups: z
    .array(MergeGroupSchema)
    .describe("Groups of rules to merge. Empty if no merges needed."),
});

// --- Consolidation prompt ---

function buildConsolidationPrompt(
  /** The scope's rules keyed by label, as `labelRules` returns them. */
  rules: ReadonlyMap<string, { rule: string; category: string; observationCount: number }>,
): string {
  const rulesList = [...rules]
    .map(([label, r]) => `- [${label}] (${r.category}, seen ${r.observationCount}x) ${r.rule}`)
    .join("\n");

  return `You are a rule consolidation assistant. You have a list of behavioral rules extracted from conversations with a user. Some rules may be semantically equivalent or overlapping.

## Task

Group rules that say essentially the same thing and produce a single, clear merged version for each group. Rules that are genuinely distinct should NOT be merged.

## Constraints

- Only merge rules within the same category. Never merge across categories.
- The merged rule should capture all the intent of the originals without being overly specific.
- Prefer concise merged rules — combine, don't concatenate.
- If no rules can be merged, return an empty groups array.
- Each rule should appear in at most one group.

## Rules

${rulesList}

Identify groups of semantically equivalent rules and produce merged versions.`;
}

// --- Consolidation logic ---

export interface ConsolidationDeps {
  provider: LlmProvider;
  model: string;
  runInTx: Transactor;
  store: Pick<AgentStore, "getCorrections" | "replaceRules"> & RuleAccessStore;
}

export interface ConsolidationResult {
  mergedGroups: number;
  rulesRemoved: number;
}

export async function consolidateRules(
  fire: { profileId: string; userId: string },
  deps: ConsolidationDeps,
): Promise<ConsolidationResult> {
  const allRules = await deps.runInTx(async (tx) =>
    // Learned rules only, which don't ask whether the user's instructions are seen.
    deps.store.getCorrections(
      tx,
      await loadFireRuleScope(tx, deps.store, { ...fire, seesUserRules: false }),
    ),
  );
  // Group by user, origin and channel so each LLM invocation only sees rules
  // of one scope. `replaceRules` writes the merged row with the scope it was
  // called with, so per-scope runs preserve it without giving the LLM any
  // opportunity to propose a cross-scope merge.
  const liveRules = allRules.filter((r) => r.status === "live");
  const byScope = R.groupBy(liveRules, (r) => JSON.stringify([r.userId, r.origin, r.channelType]));

  let mergedGroups = 0;
  let rulesRemoved = 0;

  for (const rules of Object.values(byScope)) {
    if (rules.length < 2) {
      continue;
    }
    const result = await consolidateScope(
      rules,
      R.pick(rules[0], ["userId", "origin", "channelType"]),
      deps,
    );
    mergedGroups += result.mergedGroups;
    rulesRemoved += result.rulesRemoved;
  }

  logger.info({ mergedGroups, rulesRemoved }, "rule consolidation complete");

  return { mergedGroups, rulesRemoved };
}

async function consolidateScope(
  rules: ReadonlyArray<{
    id: string;
    rule: string;
    category: string;
    observationCount: number;
    priority: number;
  }>,
  scope: Pick<ExtractionRule, "userId" | "origin" | "channelType">,
  deps: ConsolidationDeps,
): Promise<ConsolidationResult> {
  // The prompt lists each rule under a short label rather than its id; a
  // group's `originalIds` carries labels back.
  const { channelType } = scope;
  const byLabel = labelRules(rules);
  const systemPrompt = buildConsolidationPrompt(byLabel);

  const { data } = await chatTyped({
    provider: deps.provider,
    model: deps.model,
    system: systemPrompt,
    messages: [{ role: "user", content: "Consolidate the rules above." }],
    schema: ConsolidationSchema,
    name: "rule-consolidation",
    repair: {},
  });

  let mergedGroups = 0;
  let rulesRemoved = 0;
  const consumedIds = new Set<string>();

  for (const group of data.groups) {
    const unknownLabels = group.originalIds.filter((label) => !byLabel.has(label));
    if (unknownLabels.length > 0) {
      logger.warn(
        { group, unknownLabels, channelType },
        "merge group names a rule label outside the list — skipped",
      );
      continue;
    }
    const originals = [...byLabel]
      .filter(([label]) => group.originalIds.includes(label))
      .map(([, rule]) => rule);
    const oldIds = originals.map((r) => r.id);

    // Validate: no repeated label, no overlap with an earlier group, category matches
    if (
      originals.length !== group.originalIds.length ||
      originals.some((r) => r.category !== group.category) ||
      oldIds.some((id) => consumedIds.has(id))
    ) {
      logger.warn({ group, channelType }, "invalid merge group from LLM — skipped");
      continue;
    }
    for (const id of oldIds) {
      consumedIds.add(id);
    }

    const totalObservations = originals.reduce((sum, r) => sum + r.observationCount, 0);

    const replaced = await deps.runInTx((tx) =>
      deps.store.replaceRules(tx, {
        oldIds,
        newRule: {
          rule: group.mergedRule,
          category: group.category,
          profileId: null,
          ...scope,
          priority: 100,
          observationCount: totalObservations,
        },
      }),
    );
    if (replaced.isErr()) {
      logger.warn(
        { oldIds, channelType, deleted: replaced.error.deleted },
        "merge group holds a rule retired or merged since it was listed — skipped",
      );
      continue;
    }

    mergedGroups++;
    rulesRemoved += oldIds.length - 1; // each group replaces N rules with 1
  }

  return { mergedGroups, rulesRemoved };
}
