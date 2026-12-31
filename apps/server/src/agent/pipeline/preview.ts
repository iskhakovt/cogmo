/**
 * Render a compiled pipeline definition as the plain text the owner reads
 * before activating it. The preview IS the contract — every envelope decision
 * (trigger, gates, timeout actions, loop bounds, tools, output schemas) must
 * be visible in it, no hidden behavior (design/pipelines.md → Definition
 * Lifecycle). A model wrote the definition, so every text of its own goes
 * through {@link shown}.
 */

import { match } from "ts-pattern";
import { DEFAULT_STAGE_TOOLS, stageToolPatterns } from "./stage-tool-list.js";
import type { PipelineDefinition, Stage, StageOutput, TimeoutAction } from "./types.js";

export function renderPipelinePreview(definition: PipelineDefinition): string {
  return [
    `Pipeline: ${definition.name}`,
    `Trigger: ${renderTrigger(definition)}`,
    "",
    ...definition.stages.map((stage, i) => `${i + 1}. ${renderStage(stage, definition)}`),
  ].join("\n");
}

function renderTrigger(definition: PipelineDefinition): string {
  const { trigger } = definition;
  return match(trigger)
    .with({ kind: "command" }, (t) => `you say "${shown(t.phrase)}"`)
    .with({ kind: "cron" }, (t) => `on schedule ${shown(t.schedule)} (${shown(t.timezone)})`)
    .with({ kind: "event" }, (t) => `on event ${renderEvent(t.source, t.filter)}`)
    .exhaustive();
}

function renderEvent(name: string, filter: string | undefined): string {
  return `${shown(name)}${filter === undefined ? "" : ` matching ${shown(filter)}`}`;
}

function renderStage(stage: Stage, definition: PipelineDefinition): string {
  const lines: string[] = match(stage)
    .with({ kind: "agentic" }, (s) => [
      `${s.id}: ${shown(s.instructions ?? s.id)}`,
      `Tools: ${renderTools(s.tools)}`,
      ...(s.output !== undefined ? [`Produces: ${renderOutput(s.output)}`] : []),
    ])
    .with({ kind: "gate" }, (s) => [
      `GATE ${s.id}: ${shown(s.instructions ?? "your approval")} (${s.gate ? renderDeadline(s.gate.timeout, s.gate.onTimeout) : "no timeout"})`,
    ])
    .with({ kind: "wait" }, (s) => [
      s.wait
        ? `${s.id}: wait for ${renderEvent(s.wait.event, s.wait.filter)} (${renderDeadline(s.wait.timeout, s.wait.onTimeout)})`
        : `${s.id}: wait`,
      ...(s.instructions !== undefined ? [shown(s.instructions)] : []),
    ])
    .exhaustive();

  if (stage.loop !== undefined) {
    const targetPosition = definition.stages.findIndex((s) => s.id === stage.loop?.backTo) + 1;
    lines.push(
      `Repeats from step ${targetPosition} until "${shown(stage.loop.until)}", max ${stage.loop.maxIterations} rounds`,
    );
  }

  return lines.join(CONTINUED);
}

function renderTools(tools: Stage["tools"]): string {
  if (tools === undefined) return `only reading: ${DEFAULT_STAGE_TOOLS.join(", ")}`;
  const patterns = new Set(stageToolPatterns(tools));
  return tools
    .map((tool) => (patterns.has(tool) ? `${shown(tool)} (Cogmo's own only)` : shown(tool)))
    .join(", ");
}

function renderOutput(output: StageOutput): string {
  return match(output)
    .with({ kind: "json" }, ({ schema }) => `JSON as ${shown(JSON.stringify(schema))}`)
    .with({ kind: "text" }, { kind: "plan" }, { kind: "pr_metadata" }, ({ kind }) => kind)
    .exhaustive();
}

function renderDeadline(timeout: string, action: TimeoutAction): string {
  return match(action)
    .with({ kind: "proceed" }, () => `${timeout} timeout, then proceeds`)
    .with({ kind: "abort" }, () => `${timeout} timeout, then aborts`)
    .with(
      { kind: "remind" },
      (a) => `${timeout} timeout, reminds ×${a.maxReminders} then ${a.finalAction}s`,
    )
    .exhaustive();
}

/** A stage's further lines are indented, so none reads as a stage of its own. */
const CONTINUED = "\n   ";

/** Everything a reader wouldn't see, or would see elsewhere than it stands. */
const INVISIBLE = /[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}]/gu;

/** A line break, a tab and the selector that makes a character an emoji. */
const HARMLESS: ReadonlySet<string> = new Set(["\n", "\t", "\u{FE0F}"]);

/** Text of the definition, its invisible characters spelled out and its lines indented. */
function shown(text: string): string {
  return text
    .replace(INVISIBLE, (char) =>
      HARMLESS.has(char) ? char : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    )
    .replaceAll("\n", CONTINUED);
}
