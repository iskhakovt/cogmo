/**
 * Pipelines namespace on the per-turn `Service` — the `define_pipeline` /
 * `activate_pipeline` / `list_pipelines` tool surface.
 *
 * Per-conversation scope: userId is baked in at factory time, mirroring
 * the scheduling namespace. Definitions insert inactive. The agent can only ask
 * for one to be activated: the user does it, by the button under the preview
 * (`activate-shown-version.ts`; design/pipelines.md → Definition Lifecycle).
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import type { Question } from "../question.js";
import {
  activationQuestion,
  activationRequest,
  loadPipelineStanding,
} from "./activation-request.js";
import { type CompileError, compilePipeline } from "./compile.js";
import { renderPipelinePreview } from "./preview.js";
import {
  type StartedPipelineRun,
  type StartPipelineRunDeps,
  startPipelineRun,
} from "./start-run.js";
import type { PipelineDefinitionRow, PipelineStore } from "./store/index.js";
import type { Trigger } from "./types.js";
import type { ValidationContext } from "./validate.js";

const log = logger.child({ component: "pipeline.service" });

/** Per-user cap on definition rows (all names, all versions). Backstop against a define loop. */
export const DEFAULT_PIPELINE_DEFINITION_CAP = 500;

/** Bound on the free text a definition compiles from — also the compiler's input budget. */
export const MAX_SOURCE_TEXT_LENGTH = 8000;

export type PipelinesError =
  | { kind: "compile_failed"; issues: ReadonlyArray<{ path: string; message: string }> }
  | { kind: "source_too_long"; length: number; maxLength: number }
  | { kind: "definition_cap_exceeded"; limit: number; current: number }
  | { kind: "not_found"; name: string; version?: number }
  | {
      kind: "activation_not_shown";
      name: string;
      version: number;
      reason: "no_channel" | "post_failed";
    }
  | { kind: "not_active"; name: string }
  | { kind: "unsupported_features"; name: string; features: ReadonlyArray<string> }
  | { kind: "no_reachable_channel" }
  | { kind: "no_gate_channel" }
  | { kind: "chat_left"; gates: boolean }
  | { kind: "runs_unavailable" };

export interface DefinePipelineResult {
  id: string;
  name: string;
  version: number;
  /** What the user is shown again, with the button, when activation is requested. */
  preview: string;
}

export interface PipelineSummary {
  name: string;
  latestVersion: number;
  activeVersion: number | null;
  trigger: Trigger;
  stageCount: number;
}

export interface PipelinesService {
  /**
   * Compile free text into a definition and store it as a new inactive
   * version. Returns its preview; nothing runs until the user activates it
   * ({@link requestActivation}). `signal` cancels the compile.
   */
  define(args: {
    sourceText: string;
    signal?: AbortSignal;
  }): Promise<Result<DefinePipelineResult, PipelinesError>>;

  /**
   * Show the user a named definition, its latest version unless `version` is
   * given, with the button that activates it. Nothing here activates one.
   */
  requestActivation(args: {
    name: string;
    version?: number;
  }): Promise<
    Result<
      { name: string; version: number; status: "requested" | "already_active" },
      PipelinesError
    >
  >;

  /** One summary per pipeline name, with active + latest version. */
  list(): Promise<ReadonlyArray<PipelineSummary>>;

  /**
   * Start a run of the named pipeline's active version. `idempotencyKey`
   * is the durable tool call's key — a retry of the same call recovers the
   * run it already opened. Without one each call opens a run. `originTurnId`
   * is the turn that called the tool, whose reply the first stage waits for;
   * null outside a turn.
   */
  start(args: {
    name: string;
    idempotencyKey?: string;
    originTurnId: string | null;
  }): Promise<Result<StartedPipelineRun, PipelinesError>>;
}

/** `no_channel`: none of the conversation's chats can show the button. */
export type PostActivation = (
  question: Question,
) => Promise<"posted" | "no_channel" | "post_failed">;

export interface PipelinesServiceDeps {
  runInTx: Transactor;
  store: PipelineStore;
  userId: string;
  /** Per-turn provider lookup — the compiler runs on the conversation's current model. */
  resolveProvider: LlmProviderResolver;
  model: string;
  validation: ValidationContext;
  /** Posts a definition's preview, with its Activate button, to the user's chat. */
  postActivation: PostActivation;
  definitionCap?: number;
  /**
   * Run-engine wiring for `start`. Absent where runs can't be started (unit
   * setups that exercise only definitions); `start` then returns
   * `runs_unavailable`.
   */
  run?: {
    deps: StartPipelineRunDeps;
    profileId: string;
  };
}

export function createPipelinesService(deps: PipelinesServiceDeps): PipelinesService {
  const definitionCap = deps.definitionCap ?? DEFAULT_PIPELINE_DEFINITION_CAP;

  return {
    async define(args) {
      if (args.sourceText.length > MAX_SOURCE_TEXT_LENGTH) {
        return err({
          kind: "source_too_long" as const,
          length: args.sourceText.length,
          maxLength: MAX_SOURCE_TEXT_LENGTH,
        });
      }

      // Cheap cap pre-check before the billable compile — a capped user
      // shouldn't burn an LLM call to learn they're capped. The in-tx
      // check below stays authoritative (this read is racy by design).
      const precheckCount = await deps.runInTx((tx) =>
        deps.store.countDefinitions(tx, deps.userId),
      );
      if (precheckCount >= definitionCap) {
        return err({
          kind: "definition_cap_exceeded" as const,
          limit: definitionCap,
          current: precheckCount,
        });
      }

      const { provider } = await deps.resolveProvider(deps.model);
      const compiled = await compilePipeline(
        { provider, model: deps.model, validation: deps.validation },
        {
          sourceText: args.sourceText,
          ...(args.signal !== undefined && { signal: args.signal }),
        },
      );
      if (compiled.isErr()) {
        return err(toCompileFailed(compiled.error));
      }
      const { definition } = compiled.value;

      // Cap check + insert in one tx. Same predicate-race caveat as the
      // scheduling cap: REPEATABLE READ doesn't predicate-lock, two
      // concurrent defines can exceed the cap by one — benign at this
      // scale (see .agents/rules/store-pattern.md).
      const result = await deps.runInTx(async (tx) => {
        const current = await deps.store.countDefinitions(tx, deps.userId);
        if (current >= definitionCap) {
          return err({
            kind: "definition_cap_exceeded" as const,
            limit: definitionCap,
            current,
          });
        }
        const row = await deps.store.insertDefinition(tx, {
          userId: deps.userId,
          name: definition.name,
          sourceText: args.sourceText,
          compiled: definition,
        });
        return ok(row);
      });
      if (result.isErr()) return err(result.error);

      const row = result.value;
      log.info(
        { definitionId: row.id, name: row.name, version: row.version, userId: deps.userId },
        "pipeline definition compiled and stored (inactive)",
      );
      return ok({
        id: row.id,
        name: row.name,
        version: row.version,
        preview: renderPipelinePreview(row.compiled),
      });
    },

    async requestActivation(args) {
      const found = await deps.runInTx(async (tx) => {
        const row = await deps.store.getDefinitionByName(tx, deps.userId, args.name, args.version);
        const standing = await loadPipelineStanding(tx, deps.store, {
          userId: deps.userId,
          name: args.name,
        });
        return row !== undefined && standing !== null ? { row, standing } : null;
      });
      if (found === null) {
        return err({
          kind: "not_found" as const,
          name: args.name,
          ...(args.version !== undefined && { version: args.version }),
        });
      }
      const { row, standing } = found;
      const { name, version } = row;
      if (row.active) return ok({ name, version, status: "already_active" as const });
      const post = await deps.postActivation(activationQuestion(activationRequest(row, standing)));
      return match(post)
        .with("posted", () => ok({ name, version, status: "requested" as const }))
        .with("no_channel", "post_failed", (reason) =>
          err({ kind: "activation_not_shown" as const, name, version, reason }),
        )
        .exhaustive();
    },

    async list() {
      const rows = await deps.runInTx((tx) => deps.store.listDefinitions(tx, deps.userId));
      return summarize(rows);
    },

    async start(args) {
      if (!deps.run) return err({ kind: "runs_unavailable" as const });
      const started = await startPipelineRun(deps.run.deps, {
        userId: deps.userId,
        profileId: deps.run.profileId,
        name: args.name,
        ...(args.idempotencyKey !== undefined && { idempotencyKey: args.idempotencyKey }),
        originTurnId: args.originTurnId,
      });
      if (started.isErr()) return err(started.error);
      log.info(
        {
          runId: started.value.runId,
          version: started.value.version,
          recovered: started.value.recovered,
          userId: deps.userId,
        },
        "pipeline run started",
      );
      return ok(started.value);
    },
  };
}

function toCompileFailed(error: CompileError): PipelinesError {
  return { kind: "compile_failed", issues: error.issues };
}

function summarize(rows: readonly PipelineDefinitionRow[]): PipelineSummary[] {
  const byName = new Map<string, PipelineDefinitionRow[]>();
  for (const row of rows) {
    const group = byName.get(row.name);
    if (group) group.push(row);
    else byName.set(row.name, [row]);
  }
  return [...byName.entries()].flatMap(([name, group]) => {
    // listDefinitions orders version DESC within a name, so group[0] is
    // latest; groups are built non-empty, the guard narrows without a cast.
    const latest = group[0];
    if (latest === undefined) return [];
    const active = group.find((r) => r.active);
    return [
      {
        name,
        latestVersion: latest.version,
        activeVersion: active?.version ?? null,
        trigger: latest.compiled.trigger,
        stageCount: latest.compiled.stages.length,
      },
    ];
  });
}
