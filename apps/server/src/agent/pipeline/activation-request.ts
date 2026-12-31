import { createHash } from "node:crypto";
import { UUID_PATTERN } from "../../util/uuid.js";
import { renderPipelinePreview } from "./preview.js";
import type { PipelineDefinitionRow } from "./store/index.js";

/**
 * The Activate button under a pipeline's preview, and the token that ties it to
 * what the preview showed (design/pipelines.md → Definition Lifecycle).
 */

/** Mutable arrays match grammY's Bot API types. */
export interface PipelineActivationInlineKeyboardMarkup {
  inline_keyboard: { text: string; callback_data: string }[][];
}

export interface PipelineActivationTap {
  definitionId: string;
  token: string;
}

/** A stored definition as its owner is asked to activate it. */
export interface PipelineActivationRequest extends PipelineActivationTap {
  name: string;
  version: number;
  preview: string;
}

/**
 * `latestVersion` is the newest of the pipeline's versions, this one or a later
 * one. The token is of it and of the preview's text, so it goes stale once
 * another version is defined, or this build reads the definition differently.
 */
export function activationRequest(
  row: PipelineDefinitionRow,
  latestVersion: number,
): PipelineActivationRequest {
  const preview = renderPipelinePreview(row.compiled);
  const token = createHash("sha256")
    .update(JSON.stringify([row.id, latestVersion, preview]))
    .digest("hex")
    .slice(0, 16);
  return { definitionId: row.id, token, name: row.name, version: row.version, preview };
}

export function buildPipelineActivationKeyboard({
  definitionId,
  token,
}: PipelineActivationTap): PipelineActivationInlineKeyboardMarkup {
  // `pipeact:` (8) + UUID (36) + `:` (1) + token (16) = 61 of Telegram's 64 bytes.
  const data = `pipeact:${definitionId}:${token}`;
  return { inline_keyboard: [[{ text: "✅ Activate this version", callback_data: data }]] };
}

/** Regex for grammY's `bot.callbackQuery(REGEX, ...)` registration. */
export const PIPELINE_ACTIVATION_CALLBACK_REGEX = new RegExp(
  `^pipeact:(${UUID_PATTERN}):([0-9a-f]{16})$`,
);

/** Null for data that isn't such a button's. */
export function parsePipelineActivationTap(data: string): PipelineActivationTap | null {
  const [, definitionId, token] = PIPELINE_ACTIVATION_CALLBACK_REGEX.exec(data) ?? [];
  return definitionId === undefined || token === undefined ? null : { definitionId, token };
}
