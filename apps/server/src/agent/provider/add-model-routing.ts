/**
 * Add a model-routing entry — domain use case shared by the wizard's model
 * picker step and `cogmo model add`.
 *
 * Inserts a `model_providers` row pointing the given model id at the given
 * provider, optionally with explicit context-window / max-output overrides
 * that the resolver will treat as authoritative. Picks the next free
 * `position` for the model when one isn't supplied. A model already routed
 * to the provider, a position taken or past the column's range, or a
 * provider deleted meanwhile, is an `Err`.
 */
import { err, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { commitIfOk } from "../../db/transactor.js";
import type { Effort } from "../../llm/effort.js";
import type { ExtraBody } from "../../llm/extra-body.js";
import type { AddModelRoutingError } from "../store/errors.js";
import type { LlmProviderStore } from "../store/index.js";

export interface AddModelRoutingArgs {
  model: string;
  providerId: string;
  /**
   * Hide the model from the user-facing `/model` picker. Defaults to
   * `true` — internal-only models (summarization, experimental) should
   * pass `false`.
   */
  userSelectable?: boolean;
  /**
   * Position in the fallback chain for this model. When omitted, picks
   * the next available value via {@link LlmProviderStore.getNextModelProviderPosition}
   * so the UNIQUE constraint on `(model, position)` doesn't trip.
   */
  position?: number;
  /**
   * Optional explicit override. Leave `undefined` to let the resolver fall
   * back through LiteLLM JSON → conservative default.
   */
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  /**
   * Extra chat-completions request fields for the model, on an
   * OpenAI-compatible provider. Leave `undefined` to send only the adapter's.
   */
  extraBody?: ExtraBody | null;
  /** Effort for the model, on an Anthropic provider. Leave `undefined` for the model's default. */
  effort?: Effort | null;
}

/** `model_providers.position` is a Postgres `integer`. */
const MAX_POSITION = 2_147_483_647;

export interface AddModelRoutingDeps {
  runInTx: Transactor;
  agentStore: LlmProviderStore;
}

/**
 * Reject a limit that cannot describe a real model — zero max-output makes
 * every request from the row invalid. `resolveLimits` ignores one that is
 * already stored; this keeps new ones out.
 */
function assertPositiveLimit(label: string, value: number | null | undefined): void {
  if (value != null && value <= 0) {
    throw new Error(`${label} must be a positive number of tokens, got ${value}`);
  }
}

type RoutingResult = Result<{ id: string; position: number }, AddModelRoutingError>;

export async function addModelRouting(
  deps: AddModelRoutingDeps,
  args: AddModelRoutingArgs,
): Promise<RoutingResult> {
  assertPositiveLimit("contextWindow", args.contextWindow);
  assertPositiveLimit("maxOutputTokens", args.maxOutputTokens);
  return commitIfOk(deps.runInTx, async (tx): Promise<RoutingResult> => {
    const position =
      args.position ?? (await deps.agentStore.getNextModelProviderPosition(tx, args.model));
    if (position > MAX_POSITION) {
      return err({ kind: "model_position_out_of_range", model: args.model, position });
    }
    const added = await deps.agentStore.addModelProvider(tx, {
      model: args.model,
      providerId: args.providerId,
      position,
      userSelectable: args.userSelectable ?? true,
      contextWindow: args.contextWindow ?? null,
      maxOutputTokens: args.maxOutputTokens ?? null,
      extraBody: args.extraBody ?? null,
      effort: args.effort ?? null,
    });
    return added.map(({ id }) => ({ id, position }));
  });
}
