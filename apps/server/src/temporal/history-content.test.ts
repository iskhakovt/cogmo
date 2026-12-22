/**
 * No recorded history holds a field that names user-written text
 * (.agents/rules/temporal.md → Activities). The recordings are the workflows'
 * real payloads, so a label that starts riding in an argument, a signal or a
 * result shows here once its history is re-recorded. It goes by the field's
 * name: text under a name not listed passes.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const DIR = new URL("../../test/fixtures/temporal/", import.meta.url);

/** Fields that hold what a user, a model or a provider wrote, wherever this codebase uses them. */
const CONTENT_FIELDS: ReadonlySet<string> = new Set([
  "branch",
  "compartment",
  "content",
  "description",
  "detail",
  "errors",
  "label",
  "labels",
  "message",
  "profileClass",
  "prompt",
  "skillName",
  "text",
  "title",
]);

const Payload = z.object({ metadata: z.unknown(), data: z.base64() });

/** Every JSON payload in a history, decoded. */
function payloadsOf(node: unknown): unknown[] {
  if (typeof node !== "object" || node === null) return [];
  const payload = Payload.safeParse(node);
  if (payload.success) {
    const text = Buffer.from(payload.data.data, "base64").toString("utf8");
    return text === "" ? [] : [JSON.parse(text)];
  }
  return Object.values(node).flatMap(payloadsOf);
}

/** The content fields of `value` that hold text, at any depth. */
function contentFields(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, held]) => [
    ...(CONTENT_FIELDS.has(key) && holdsText(held) ? [key] : []),
    ...contentFields(held),
  ]);
}

function holdsText(value: unknown): boolean {
  return Array.isArray(value) ? value.some(holdsText) : typeof value === "string";
}

describe("recorded histories", () => {
  const files = readdirSync(DIR).filter((file) => file.endsWith(".history.json"));

  it.each(files)("%s holds no user-written field", (file) => {
    const payloads = payloadsOf(JSON.parse(readFileSync(new URL(file, DIR), "utf8")));

    expect(payloads.flatMap(contentFields)).toEqual([]);
  });

  it("decodes the payloads it checks", () => {
    const data = Buffer.from(JSON.stringify({ event: { data: { skillName: "brief" } } })).toString(
      "base64",
    );

    expect(
      payloadsOf({ events: [{ input: [{ metadata: {}, data }] }] }).flatMap(contentFields),
    ).toEqual(["skillName"]);
  });
});
