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
  if (isRecord(value)) {
    // `fromEntries` keeps a key named `__proto__`, which an assignment would drop.
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

/** `text` with what Postgres's `jsonb` can't hold, NUL and lone surrogates, as U+FFFD. */
function storableText(text: string): string {
  return text.replaceAll("\0", "\ufffd").toWellFormed();
}

function storable(value: unknown): unknown {
  if (typeof value === "string") return storableText(value);
  if (Array.isArray(value)) return value.map(storable);
  return isRecord(value) ? storableRecord(value) : value;
}

/** The record with storable keys and values. A key that would take another's name is lengthened. */
function storableRecord(record: Record<string, unknown>): Record<string, unknown> {
  const taken = new Set(Object.keys(record));
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      let name = storableText(key);
      while (name !== key && taken.has(name)) name += "\ufffd";
      taken.add(name);
      return [name, storable(value)];
    }),
  );
}

/**
 * A listed tool as a pin holds it. The model is offered the pin, so it reads
 * the same replacements the owner does. The hash is of what the server sent,
 * so a change that the replacements hide still needs an approval.
 */
export function pinnedTool({
  name,
  description,
  inputSchema,
}: McpToolDescriptor): PinnedToolSnapshot {
  const schemaSnapshot = {
    description: storableText(description),
    inputSchema: storableRecord(inputSchema),
  };
  return {
    toolName: name,
    schemaHash: hashToolSchema({ description, inputSchema }),
    schemaSnapshot,
  };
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
      changedLines(
        path === "" ? segment(key) : `${path}.${segment(key)}`,
        own(before, key),
        own(after, key),
      ),
    );
  }
  return [`${visible(path)}\n  was: ${shown(before)}\n  now: ${shown(after)}`];
}

/** A path's part: quoted unless it is a plain name, so that no key reads as two. */
function segment(key: string): string {
  return /^[\w$-]+$/.test(key) ? key : JSON.stringify(key);
}

/** The key's value, or undefined when it is only inherited, as `constructor` is. */
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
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
