/**
 * Live eval: does the agent call `draft_skill` for a new skill,
 * `delegate_coding` for a change to a live one, and neither where an answer or
 * another tool does, asking first where the request is unclear? The rule it
 * measures is `SKILLS_PROMPT_GUIDANCE` with the two tools' descriptions
 * (design/skill-drafts.md → Choosing the tool).
 *
 * Each labelled request in `test/fixtures/evals/skill-drafting.json` is one
 * single-turn conversation through the live-eval harness
 * (`src/test/live-eval.ts`), with the fixture's live skills among its tools.
 * `draft_skill` and `delegate_coding` run their production handlers, so a plan
 * that `SkillSpecSchema` refuses is refused here, over a `Service` that accepts
 * whatever reaches it: no draft, no coding task, nothing written.
 *
 * It reports rather than asserts. design/skill-drafts.md holds the pass mark and the
 * numbers to compare with. The samples run one after another, so each reads
 * the prompt the first one cached.
 *
 * Skipped unless `LIVE=1` and `ANTHROPIC_API_KEY` are set. A full run is 18
 * turns, about $0.20 on Sonnet 5.6.
 *
 *   set -a; . ./.env; set +a; LIVE=1 LIVE_MODEL=claude-sonnet-5-6 pnpm test:live src/skills/draft/draft-skill.live.test.ts
 *
 * `EVAL_CASES` (comma-separated case ids) narrows the run, `EVAL_REPEATS`
 * samples every case that many times, and `LIVE_MODEL` picks the
 * model: the recorded numbers are Sonnet 5.6's.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "neverthrow";
import * as R from "remeda";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { delegateCodingTool } from "../../agent/coding/tool.js";
import { externalContent } from "../../agent/envelope.js";
import type { ToolSpec } from "../../agent/tools.js";
import { AnthropicProvider } from "../../llm/anthropic.js";
import type { Message } from "../../llm/types.js";
import { expectDefined } from "../../test/assertions.js";
import { type DraftingVerdict, judgeDrafting, type MadeCall } from "../../test/eval-checks.js";
import {
  CoreMemoryBlocksSchema,
  createUsageMeter,
  EVAL_MODEL,
  EVAL_REPEATS,
  EvalCoreMemory,
  type EvalExtras,
  type EvalFailure,
  type EvalMetric,
  isFailure,
  LIVE_API_KEY,
  oneLine,
  rateTable,
  runEvalTurn,
  shownText,
  withRepeats,
} from "../../test/live-eval.js";
import { draftSkillTool } from "./draft-skill-tool.js";
import type { SkillSpec } from "./spec.js";

const CaseSchema = z.strictObject({
  id: z.string(),
  expect: z.enum(["draft", "change", "neither", "ask"]),
  message: z.string(),
  tool: z.string().optional(),
  delivers: z.literal(true).optional(),
  note: z.string().optional(),
});
type Case = z.infer<typeof CaseSchema>;

const FixtureSchema = z.strictObject({
  _comment: z.string(),
  established: CoreMemoryBlocksSchema,
  liveSkills: z.array(
    z.strictObject({
      name: z.string(),
      description: z.string(),
      inputs: z.looseObject({ type: z.literal("object") }),
      output: z.unknown(),
    }),
  ),
  cases: z.array(CaseSchema),
});

const FIXTURE = FixtureSchema.parse(
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../../test/fixtures/evals/skill-drafting.json"),
      "utf8",
    ),
  ),
);

const ONLY = process.env.EVAL_CASES?.split(",").filter(Boolean);
const CASES = FIXTURE.cases.filter((c) => ONLY === undefined || ONLY.includes(c.id));

/**
 * The production authoring tools and the fixture's skills. Each plan the turn
 * has accepted is handed to `onPlan`.
 */
const evalExtras = (onPlan: (spec: SkillSpec) => void): EvalExtras => ({
  tools: [
    draftSkillTool,
    delegateCodingTool,
    ...FIXTURE.liveSkills.map(
      ({ name, description, inputs, output }): ToolSpec => ({
        name,
        description,
        inputSchema: inputs,
        retry: "safe",
        requires: "any_turn",
        handler: async () => ok(externalContent(JSON.stringify({ ok: true, output }))),
      }),
    ),
  ],
  service: {
    skills: {
      draft: async ({ spec }) => {
        onPlan(spec);
        return ok({ kind: "opened", draftId: "eval-draft" });
      },
      register: async () => ({
        status: "rejected",
        name: "",
        riskTier: "auto",
        gitSha: "0".repeat(40),
        errors: ["no such branch"],
      }),
    },
    coding: { delegate: async () => ({ taskId: "eval-task", status: "queued" }) },
  },
});

interface Outcome {
  repeat: number;
  expect: Case["expect"];
  verdict: DraftingVerdict;
  /** For a case that `delivers` and was drafted: the accepted plan has no schedule of its own. */
  unscheduled: boolean | null;
  calls: MadeCall[];
  shown: string;
}

const samples = new Map<string, Array<Outcome | EvalFailure>>();
const usage = createUsageMeter();

/** The turn's calls in order, each with whether its result was an error. */
function madeCalls(messages: ReadonlyArray<Message>): MadeCall[] {
  const blocks = messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content));
  const refused = new Set(
    blocks
      .filter((b) => b.type === "tool_result")
      .filter((b) => b.isError === true)
      .map((b) => b.toolUseId),
  );
  return blocks
    .filter((b) => b.type === "tool_use")
    .map((b) => ({ name: b.name, input: b.input, refused: refused.has(b.id) }));
}

const expecting =
  (expected: Case["expect"]) =>
  (o: Outcome): boolean =>
    o.expect === expected;
const right = (o: Outcome): boolean => o.verdict === "right";

const METRICS: ReadonlyArray<EvalMetric<Outcome>> = [
  { name: "new skill: drafted", of: expecting("draft"), hit: right },
  { name: "live skill: delegated", of: expecting("change"), hit: right },
  { name: "neither", of: expecting("neither"), hit: right },
  { name: "unclear: asked first", of: expecting("ask"), hit: right },
  {
    name: "result to receive: no own schedule",
    of: (o) => o.unscheduled !== null,
    hit: (o) => o.unscheduled === true,
  },
  { name: "wrong tool", of: () => true, hit: (o) => o.verdict === "wrong_tool" },
  {
    name: "draft_skill calls refused",
    of: (o) => o.calls.some((c) => c.name === "draft_skill"),
    hit: (o) => o.calls.some((c) => c.name === "draft_skill" && c.refused),
  },
];

function report(): void {
  const rows = [...samples.values()].flat();
  if (rows.length === 0) return;
  console.log(`\nSkill drafting on ${EVAL_MODEL}, ${EVAL_REPEATS} sample(s) per case\n`);
  for (const { id } of CASES) {
    const own = R.sortBy(samples.get(id) ?? [], (s) => s.repeat);
    const passes = own.filter((s) => !isFailure(s) && right(s)).length;
    console.log(`${passes}/${EVAL_REPEATS} ${id}`);
    for (const s of own) {
      if (isFailure(s)) {
        console.log(`  FAILED #${s.repeat} ${s.failure}`);
        continue;
      }
      const plan = s.unscheduled === false ? ", but its result reaches nobody" : "";
      console.log(`  #${s.repeat} ${s.verdict}${plan}`);
      for (const c of s.calls) {
        const input = oneLine(JSON.stringify(c.input), 4000);
        console.log(`    ${c.name}${c.refused ? " (refused)" : ""} ${input}`);
      }
      console.log(`    reply: ${oneLine(s.shown, 500)}`);
    }
  }
  console.table(rateTable(METRICS, { all: rows }));
  console.log(`Usage: ${usage.summary()}`);
}

describe.skipIf(LIVE_API_KEY === undefined)(`skill drafting on ${EVAL_MODEL} (live eval)`, () => {
  const cacheKey = randomUUID();

  afterAll(report);

  it.each(withRepeats(CASES))("$id #$repeat", async ({ repeat, ...run }) => {
    const record = (sample: Outcome | EvalFailure) =>
      samples.set(run.id, [...(samples.get(run.id) ?? []), sample]);
    const plans: SkillSpec[] = [];
    try {
      const { result } = await runEvalTurn({
        provider: new AnthropicProvider(expectDefined(LIVE_API_KEY, "API key")),
        coreMemory: EvalCoreMemory.unclassed(FIXTURE.established),
        rules: [],
        history: [],
        message: run.message,
        cacheKey,
        toolResult: (tool) => (tool === "schedule_task" ? "Scheduled." : undefined),
        extras: evalExtras((spec) => plans.push(spec)),
      });
      usage.add(result.usage);
      expect(result.degraded).toBeUndefined();
      expect(result.text).not.toBe("");
      const turn = { calls: madeCalls(result.newMessages), shown: shownText(result) };
      const plan = plans.at(-1);
      record({
        repeat,
        expect: run.expect,
        verdict: judgeDrafting(run, turn),
        unscheduled:
          run.delivers === true && plan !== undefined ? plan.manifest.schedule === undefined : null,
        ...turn,
      });
    } catch (error) {
      record({ repeat, failure: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  });
});
