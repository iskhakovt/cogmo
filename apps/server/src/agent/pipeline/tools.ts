/**
 * Agent tools for user-defined pipelines. Dumb adapters over
 * `service.pipelines` — compile/cap/ownership logic lives in the service,
 * the tools parse Zod input, render results into LLM-readable text, and
 * reject with a structured error's explanation.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Service } from "../service.js";
import { defineTool, reject, type ToolRejection, type ToolSpec } from "../tools.js";
import {
  MAX_SOURCE_TEXT_LENGTH,
  type PipelineSummary,
  type PipelinesError,
  type PipelinesService,
} from "./pipelines-service.js";

export const PIPELINES_PROMPT_GUIDANCE = `You can turn a user's described multi-stage workflow into a saved pipeline via \`define_pipeline\`. The flow is two-step:
1. \`define_pipeline\` compiles their description and returns a preview. Tell the user what it does, and which tools each stage gets. Nothing runs yet. If they want changes, call \`define_pipeline\` again with the revised description (it creates a new version).
2. When it is what they want, call \`activate_pipeline\`. It shows them the whole preview with an Activate button; only their tap activates it, so never say a pipeline is active because you called it.

To run an active pipeline, call \`start_pipeline\` when the user asks for it — by its trigger phrase or in their own words. The run continues in a new conversation of its own: tell the user it has started and that its stages and checkpoints will appear there.

Pipelines are for repeatable multi-stage workflows with checkpoints ("draft a plan, wait for my approval, then implement"). For a one-shot reminder or scheduled prompt, use \`schedule_task\` instead.`;

const defineSchema = z.object({
  description: z
    .string()
    .min(20)
    .max(MAX_SOURCE_TEXT_LENGTH)
    .describe(
      "The user's pipeline description in their own words — stages, checkpoints, repetition, " +
        "trigger. Pass their intent faithfully; do not pre-structure it into steps yourself.",
    ),
});

const activateSchema = z.object({
  name: z.string().describe("Pipeline name as returned by define_pipeline or list_pipelines."),
  version: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Specific version to activate. Omit for the latest."),
});

export const definePipelineTool: ToolSpec = defineTool({
  name: "define_pipeline",
  description:
    "Compile the user's free-text description of a multi-stage workflow into a saved pipeline " +
    "definition. Returns a preview of the compiled stages. The definition is inert until the user " +
    "activates it, which activate_pipeline asks them to.",
  schema: defineSchema,
  // Retry safe, though not without a trace: a second compile re-bills and
  // leaves a stray inert version, which no key dedups.
  retry: "safe",
  requires: "user_turn",
  handler: async ({ description }, service, ctx) => {
    const pipelines = requirePipelines(service);
    if (pipelines.isErr()) return err(pipelines.error);
    const result = await pipelines.value.define({
      sourceText: description,
      ...(ctx !== undefined && { signal: ctx.signal }),
    });
    return result
      .map(({ name, version, preview }) =>
        JSON.stringify({
          ok: true,
          name,
          version,
          preview,
          nextStep:
            "Tell the user what it does. When it is what they want, call activate_pipeline, which " +
            "shows them the preview with a button to activate it.",
        }),
      )
      .mapErr(pipelinesRejection);
  },
});

export const activatePipelineTool: ToolSpec = defineTool({
  name: "activate_pipeline",
  description:
    "Ask the user to activate a compiled pipeline definition: shows them its preview with an " +
    "Activate button. Only their tap activates it, and deactivates the version before it.",
  // Retry safe: a second run posts the same preview again, whose button does the same.
  retry: "safe",
  requires: "user_turn",
  schema: activateSchema,
  handler: async (input, service) => {
    const pipelines = requirePipelines(service);
    if (pipelines.isErr()) return err(pipelines.error);
    const result = await pipelines.value.requestActivation({
      name: input.name,
      ...(input.version !== undefined && { version: input.version }),
    });
    return result
      .map(({ name, version, status }) =>
        JSON.stringify({
          ok: true,
          name,
          version,
          status,
          note:
            (status === "requested"
              ? "Not active yet: the user has the preview and an Activate button in the chat. "
              : "This version is active already. ") +
            "Once active, command-triggered pipelines start when the user asks and you call " +
            "start_pipeline. Cron and event triggers, loops and wait stages are not runnable yet — " +
            "start_pipeline reports which features block a run.",
        }),
      )
      .mapErr(pipelinesRejection);
  },
});

export const listPipelinesTool: ToolSpec = defineTool({
  name: "list_pipelines",
  description: "List the user's pipelines with their active and latest versions.",
  schema: z.object({}),
  // Retry safe: a read.
  retry: "safe",
  requires: "any_turn",
  parallelSafe: true,
  sideEffectful: false,
  handler: async (_input, service) => {
    const pipelines = requirePipelines(service);
    if (pipelines.isErr()) return err(pipelines.error);
    const summaries = await pipelines.value.list();
    if (summaries.length === 0) return ok("No pipelines defined yet.");
    return ok(JSON.stringify(summaries.map(renderSummary)));
  },
});

const startSchema = z.object({
  name: z.string().describe("Name of the active pipeline to run, as shown by list_pipelines."),
});

export const startPipelineTool: ToolSpec = defineTool({
  name: "start_pipeline",
  description:
    "Start a run of one of the user's active pipelines. Call when the user asks to run it — " +
    "by its trigger phrase or by describing it. The run proceeds stage by stage in a new " +
    "conversation of its own, pausing at checkpoints for the user's approval.",
  schema: startSchema,
  // Retry safe: a retry dedups on `pipeline_runs.idempotency_key`.
  retry: "safe",
  requires: "user_turn",
  handler: async ({ name }, service, ctx) => {
    const pipelines = requirePipelines(service);
    if (pipelines.isErr()) return err(pipelines.error);
    ctx?.signal.throwIfAborted();
    const result = await pipelines.value.start({
      name,
      ...(ctx !== undefined && { idempotencyKey: `start_pipeline:${ctx.idempotencyKey}` }),
      originTurnId: ctx?.turnId ?? null,
    });
    return result
      .map((run) =>
        JSON.stringify({
          ok: true,
          runId: run.runId,
          name: run.name,
          version: run.version,
          firstStage: run.firstStage,
          note:
            "The run has started in a new conversation, where its stage output and checkpoints " +
            "will appear. The user's chat now points at it. A Web UI tab may stay on this " +
            `conversation, and the run's page there is /chat/${run.conversationId}. Tell the user ` +
            "it is underway.",
        }),
      )
      .mapErr(pipelinesRejection);
  },
});

export const pipelineTools: ReadonlyArray<ToolSpec> = [
  definePipelineTool,
  activatePipelineTool,
  listPipelinesTool,
  startPipelineTool,
];

/**
 * Excluded from stage tool-allowlist resolution: a pipeline run must not
 * be able to define or activate pipelines mid-run — that is a
 * self-modification surface the activation tap exists to prevent.
 * `stageToolNames` applies the exclusion to what a definition may name and
 * `restrictToStage` to what a stage is offered.
 */
export const PIPELINE_TOOL_NAMES: ReadonlyArray<string> = pipelineTools.map((t) => t.name);

function requirePipelines(service: Service): Result<PipelinesService, ToolRejection> {
  return service.pipelines
    ? ok(service.pipelines)
    : reject("Pipelines are unavailable in this context.");
}

function renderSummary(summary: PipelineSummary): Record<string, unknown> {
  return {
    name: summary.name,
    activeVersion: summary.activeVersion,
    latestVersion: summary.latestVersion,
    stages: summary.stageCount,
    trigger: summary.trigger,
  };
}

/** The rejection the model reads for a `PipelinesError`. */
function pipelinesRejection(error: PipelinesError): ToolRejection {
  const message = match(error)
    .with(
      { kind: "compile_failed" },
      (e) =>
        "Could not compile the pipeline — these points need disambiguation:\n" +
        e.issues.map((i) => `- ${i.path}: ${i.message}`).join("\n") +
        "\nAsk the user to clarify, then call define_pipeline again with the refined description.",
    )
    .with(
      { kind: "source_too_long" },
      (e) =>
        `Description is ${e.length} chars; the limit is ${e.maxLength}. Summarize the workflow and retry.`,
    )
    .with(
      { kind: "definition_cap_exceeded" },
      (e) =>
        `Definition cap reached (${e.current}/${e.limit}). The user must remove pipelines before defining more.`,
    )
    .with(
      { kind: "not_found" },
      (e) =>
        `No pipeline named "${e.name}"${e.version !== undefined ? ` with version ${e.version}` : ""}. Use list_pipelines to see what exists.`,
    )
    .with({ kind: "activation_not_shown" }, ({ name, version, reason }) =>
      reason === "no_channel"
        ? `No chat of this conversation can show the Activate button, so "${name}" stays inactive. The user can ask again from Telegram, or activate it on the server with \`cogmo pipeline activate ${name} --revision ${version}\`.`
        : `The preview of "${name}" could not be sent, so the user has no Activate button. Try again.`,
    )
    .with(
      { kind: "not_active" },
      (e) =>
        `Pipeline "${e.name}" has no active version. Use list_pipelines to check its name, and activate_pipeline to ask the user to activate it.`,
    )
    .with(
      { kind: "unsupported_features" },
      (e) =>
        `Pipeline "${e.name}" can't run yet — it uses features the run engine doesn't support: ${e.features.join(", ")}. Tell the user; they can redefine it without those features.`,
    )
    .with(
      { kind: "no_reachable_channel" },
      () => "No channel can reach the user for this run's checkpoints, so it was not started.",
    )
    .with(
      { kind: "no_gate_channel" },
      () =>
        "This pipeline has approval checkpoints, and none of the user's reachable channels can show them (approval buttons appear on Telegram and in the web UI), so it was not started.",
    )
    .with(
      { kind: "chat_left" },
      ({ gates }) =>
        "The pipeline was not started. The user has left the chat that asked for it (/new, /resume, " +
        "/end or a long silence), so the run can't take that chat back, and " +
        (gates
          ? "none of their other chats can show its approval buttons."
          : "no other chat of theirs can take it.") +
        " They can ask for it again from the chat they are in now.",
    )
    .with({ kind: "runs_unavailable" }, () => "Pipeline runs aren't available in this context.")
    .exhaustive();
  return { message };
}
