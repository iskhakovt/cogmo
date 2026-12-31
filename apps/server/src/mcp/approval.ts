import { createHash } from "node:crypto";
import * as R from "remeda";
import type { McpToolDescriptor, PinnedToolSnapshot, ToolSchemaSnapshot } from "./config.js";

/**
 * Stable SHA-256 of `{description, inputSchema}`. Object keys are recursively
 * sorted before stringification so two semantically-equal snapshots that differ
 * only in JSON property ordering hash identically. Used for schema-pinning and
 * rug-pull detection: a tool whose description or input schema changes after
 * approval flips back to `pending` and stops surfacing to the agent.
 */
export function hashToolSchema(snapshot: ToolSchemaSnapshot): string {
  const canonical = JSON.stringify(canonicalize(snapshot));
  return createHash("sha256").update(canonical).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return sorted;
  }
  return value;
}

/** A listed tool as a pin holds it. */
export function pinnedTool({
  name,
  description,
  inputSchema,
}: McpToolDescriptor): PinnedToolSnapshot {
  const schemaSnapshot = { description, inputSchema };
  return { toolName: name, schemaHash: hashToolSchema(schemaSnapshot), schemaSnapshot };
}

/**
 * What differs between the approved definition and the current one, one line
 * per value, by its path. Characters that don't show are written as escapes,
 * so the owner sees all that the model would read. Empty when nothing differs.
 */
export function describeToolChange(
  approved: ToolSchemaSnapshot,
  current: ToolSchemaSnapshot,
): string[] {
  return changedLines("", canonicalize(approved), canonicalize(current));
}

function changedLines(path: string, before: unknown, after: unknown): string[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (isRecord(before) && isRecord(after)) {
    return R.unique([...Object.keys(before), ...Object.keys(after)]).flatMap((key) =>
      changedLines(path === "" ? key : `${path}.${key}`, before[key], after[key]),
    );
  }
  return [`${visible(path)}\n  was: ${shown(before)}\n  now: ${shown(after)}`];
}

function shown(value: unknown): string {
  return value === undefined ? "(not there)" : visible(JSON.stringify(value));
}

function visible(text: string): string {
  return text.replace(
    /[\p{C}\p{Default_Ignorable_Code_Point}]|(?! )\p{Z}/gu,
    (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
