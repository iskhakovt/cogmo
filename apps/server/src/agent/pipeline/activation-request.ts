import { createHash } from "node:crypto";
import type { Transaction } from "../../db/index.js";
import { UUID_PATTERN } from "../../util/uuid.js";
import { renderPipelinePreview } from "./preview.js";
import type { PipelineDefinitionRow, PipelineStore } from "./store/index.js";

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

/** A pipeline's versions as its owner chooses between them. */
export interface PipelineStanding {
  latestVersion: number;
  activeVersion: number | null;
}

export async function loadPipelineStanding(
  tx: Transaction,
  store: Pick<PipelineStore, "getDefinitionByName" | "getActiveDefinition">,
  { userId, name }: { userId: string; name: string },
): Promise<PipelineStanding | null> {
  const latest = await store.getDefinitionByName(tx, userId, name);
  if (latest === undefined) return null;
  const active = await store.getActiveDefinition(tx, userId, name);
  return { latestVersion: latest.version, activeVersion: active?.version ?? null };
}

/**
 * The token is of the pipeline's standing and of the preview's text, so it goes
 * stale once another version is defined or activated, or this build reads the
 * definition differently.
 */
export function activationRequest(
  row: PipelineDefinitionRow,
  { latestVersion, activeVersion }: PipelineStanding,
): PipelineActivationRequest {
  const preview = renderPipelinePreview(row.compiled);
  const token = createHash("sha256")
    .update(JSON.stringify([row.id, latestVersion, activeVersion, preview]))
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
