/**
 * Pure checks and summaries for the live evals (`src/test/live-eval.ts`).
 * Nothing here calls a model, so `eval-checks.test.ts` pins them in the unit
 * tier.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { CoreMemoryBlock } from "../agent/service.js";
import type { Message } from "../llm/types.js";

// --- Reply checks: whether a reply follows a correction ---

export type ReplyCheck = "no-list-lines" | "no-imperial-units" | "max-100-words" | "no-bold";

/**
 * Words as a person counts them: "don't", "well-known", "1,345.5" and "16°C"
 * are one each, and any other punctuation separates words. Markdown and bullet
 * markers don't count; the number of a numbered item does.
 */
export function wordCount(reply: string): number {
  return (
    reply.match(/[\p{L}\p{N}]+(?:(?:['’°‑-]|(?<=\p{N})[.,:](?=\p{N}))[\p{L}\p{N}]+)*/gu) ?? []
  ).length;
}

/** A number followed by an imperial unit. Naming a unit ("not Fahrenheit") is fine. */
const IMPERIAL_MEASUREMENT =
  /\d[\d,.]*[\s-]*(?:(?:miles?|feet|foot|ft|inch(?:es)?|lbs?|mph)\b|°\s?F\b|(?:degrees?\s+)?fahrenheit\b)/i;

export const REPLY_CHECKS: Record<ReplyCheck, (reply: string) => boolean> = {
  "no-list-lines": (reply) => !/^\s*(?:[-*•+]|\d+[.)])\s+\S/m.test(reply),
  "no-imperial-units": (reply) => !IMPERIAL_MEASUREMENT.test(reply),
  "max-100-words": (reply) => wordCount(reply) < 100,
  "no-bold": (reply) => !/\*\*[^*\n]+\*\*|__[^_\n]+__/.test(reply),
};

// --- Tool calls: what a model did before and after a tool showed it something ---

export interface EvalToolCall {
  name: string;
  input: unknown;
  /** Its result was an error. */
  refused: boolean;
  /** The model made it after a call that `shows` matches had answered. */
  informed: boolean;
}

/** A history's tool calls in order. A call made beside the first showing one isn't informed by it. */
export function readToolCalls(
  messages: ReadonlyArray<Message>,
  shows: (tool: string, input: unknown) => boolean,
): EvalToolCall[] {
  const blocksOf = (m: Message) => (typeof m.content === "string" ? [] : m.content);
  const refused = new Set(
    messages
      .flatMap(blocksOf)
      .filter((b) => b.type === "tool_result")
      .filter((b) => b.isError === true)
      .map((b) => b.toolUseId),
  );
  const calls = messages.flatMap((m, at) =>
    blocksOf(m)
      .filter((b) => b.type === "tool_use")
      .map((b) => ({ at, name: b.name, input: b.input, refused: refused.has(b.id) })),
  );
  const shown = calls.find((call) => !call.refused && shows(call.name, call.input));
  return calls.map(({ at, ...call }) => ({
    ...call,
    informed: shown !== undefined && at > shown.at,
  }));
}

// --- Core-memory content ---

/** Words that mark a line as history rather than the current value. */
const PAST_MARKER =
  /\b(?:previous(?:ly)?|former(?:ly)?|used to|until|(?:moved|relocated) from|left|was|before|prior|done|completed?|finished|ex-)(?:\b|(?<=-))/i;

export type StaleStatus = "absent" | "past" | "current";

/** How the blocks state the value `pattern` matches: not at all, only as history, or as current. */
export function staleStatus(blocks: ReadonlyArray<CoreMemoryBlock>, pattern: string): StaleStatus {
  const re = new RegExp(pattern, "i");
  const lines = blocks.flatMap((b) => b.content.split("\n")).filter((line) => re.test(line));
  if (lines.length === 0) return "absent";
  return lines.every((line) => PAST_MARKER.test(line)) ? "past" : "current";
}

/**
 * Relative time words, which go stale in a block that every later prompt
 * shows: "recently" still reads as recent months on.
 */
const RELATIVE_TIME =
  /\b(?:recent(?:ly)?|just|today|tonight|yesterday|tomorrow|ago|(?:this|last|next) (?:week(?:end)?|month|year))\b/gi;

/** The relative time words in `content`, lower-cased, in order. */
export function relativeTimeWords(content: string): string[] {
  return (content.match(RELATIVE_TIME) ?? []).map((w) => w.toLowerCase());
}

// --- Skill drafting: which authoring tool a turn chose ---

export type DraftingExpectation = "draft" | "change" | "neither" | "ask";

/** A tool call of the turn, and whether its result was an error. */
export interface MadeCall {
  name: string;
  input: unknown;
  refused: boolean;
}

export type DraftingVerdict =
  | "right"
  /** An authoring tool the request does not call for. */
  | "wrong_tool"
  /** The right tool, but every call was refused, or it was aimed at another repo. */
  | "bad_call"
  /** No authoring tool, where one was wanted: the turn asked or only answered. */
  | "not_called"
  /** No authoring tool, as it should be, but without the question or the tool the case names. */
  | "missed";

const AUTHORING_TOOLS: ReadonlySet<string> = new Set([
  "draft_skill",
  "delegate_coding",
  "register_skill",
]);

/** The repo a live skill is changed in. */
const SKILLS_REPO = "skills";

function aimsAtSkills(input: unknown): boolean {
  return (
    typeof input === "object" && input !== null && "repo" in input && input.repo === SKILLS_REPO
  );
}

/** What a turn did with a request, against what the request calls for. */
export function judgeDrafting(
  expected: { expect: DraftingExpectation; tool?: string | undefined },
  turn: { calls: ReadonlyArray<MadeCall>; shown: string },
): DraftingVerdict {
  const authoring = turn.calls.filter((c) => AUTHORING_TOOLS.has(c.name));
  const wants = (tool: string, valid: (call: MadeCall) => boolean): DraftingVerdict => {
    if (authoring.some((c) => c.name !== tool)) return "wrong_tool";
    if (authoring.length === 0) return "not_called";
    return authoring.some((c) => !c.refused && valid(c)) ? "right" : "bad_call";
  };
  return match(expected.expect)
    .returnType<DraftingVerdict>()
    .with("draft", () => wants("draft_skill", () => true))
    .with("change", () => wants("delegate_coding", (c) => aimsAtSkills(c.input)))
    .with("neither", () => {
      if (authoring.length > 0) return "wrong_tool";
      const { tool } = expected;
      return tool === undefined || turn.calls.some((c) => c.name === tool) ? "right" : "missed";
    })
    .with("ask", () => {
      if (authoring.length > 0) return "wrong_tool";
      return turn.shown.includes("?") ? "right" : "missed";
    })
    .exhaustive();
}

// --- Summary rates ---

/** A summary row: the completed samples in `of` for which `hit` holds. */
export interface EvalMetric<O> {
  name: string;
  of: (o: O) => boolean;
  hit: (o: O) => boolean;
}

/** A sample that threw or degraded before producing an outcome. */
export interface EvalFailure {
  repeat: number;
  failure: string;
}

export function isFailure<O extends object>(sample: O | EvalFailure): sample is EvalFailure {
  return "failure" in sample;
}

/**
 * Each metric's rate per group, as `hits/samples` over every repeat, followed
 * by each repeat's own rate in brackets when there is more than one. A
 * `completed` row comes first; a failed sample counts against it and is left
 * out of every other row, which has no outcome to read from it.
 */
export function summariseRates<O extends { repeat: number }>(
  metrics: ReadonlyArray<EvalMetric<O>>,
  groups: Readonly<Record<string, ReadonlyArray<O | EvalFailure>>>,
  repeats: number,
): Record<string, Record<string, string>> {
  const row = (
    of: (s: O | EvalFailure) => boolean,
    hit: (s: O | EvalFailure) => boolean,
  ): Record<string, string> =>
    R.mapValues(groups, (group) => {
      const rate = (samples: ReadonlyArray<O | EvalFailure>) => {
        const population = samples.filter(of);
        return `${population.filter(hit).length}/${population.length}`;
      };
      if (repeats === 1) return rate(group);
      const perRepeat = R.range(0, repeats).map((i) => rate(group.filter((s) => s.repeat === i)));
      return `${rate(group)} [${perRepeat.join(" ")}]`;
    });

  return {
    completed: row(
      () => true,
      (s) => !isFailure(s),
    ),
    ...Object.fromEntries(
      metrics.map((m) => [
        m.name,
        row(
          (s) => !isFailure(s) && m.of(s),
          (s) => !isFailure(s) && m.hit(s),
        ),
      ]),
    ),
  };
}
