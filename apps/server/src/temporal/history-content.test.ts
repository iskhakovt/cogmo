/**
 * No recorded history holds a field that names user-written text
 * (.agents/rules/temporal.md → Activities). The recordings are the workflows'
 * real payloads, so a label that starts riding in an argument, a signal or a
 * result shows here once its history is re-recorded. It goes by the field's
 * name: text under a name not listed passes. A failure's message, which a
 * history holds outside its payloads, must be the failure's type or a fixed text.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { StageErrorDetail } from "../agent/pipeline/stage-activities.js";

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

/** A stage failure's `detail` in an argument is one of these kinds, unlike a validator's text; the type keeps the set whole. */
const STAGE_ERROR_DETAILS = {
  cancelled: true,
  conversation_held: true,
  load_provider_unavailable: true,
  load_auth: true,
  load_billing: true,
  load_bad_request: true,
  load_internal: true,
  origin_provider_unavailable: true,
  origin_auth: true,
  origin_billing: true,
  origin_bad_request: true,
  origin_internal: true,
  park_provider_unavailable: true,
  park_auth: true,
  park_billing: true,
  park_bad_request: true,
  park_internal: true,
  open_provider_unavailable: true,
  open_auth: true,
  open_billing: true,
  open_bad_request: true,
  open_internal: true,
  finish_provider_unavailable: true,
  finish_auth: true,
  finish_billing: true,
  finish_bad_request: true,
  finish_internal: true,
  report_failed: true,
  report_timed_out: true,
  report_cancelled: true,
  report_terminated: true,
  report_lane_error: true,
} as const satisfies Record<StageErrorDetail, true>;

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
    ...(CONTENT_FIELDS.has(key) && holdsText(held) && !isClosedDetail(key, held) ? [key] : []),
    ...contentFields(held),
  ]);
}

function isClosedDetail(key: string, value: unknown): boolean {
  return key === "detail" && typeof value === "string" && Object.hasOwn(STAGE_ERROR_DETAILS, value);
}

/** Messages a thrown failure may carry besides its type: the scrub's own, the SDK's for a worker shutdown, and a test handler's. */
const FIXED_MESSAGES: ReadonlySet<string> = new Set([
  "activity failed; the worker logged its error",
  "Worker is shutting down and this activity did not complete in time",
  "planned failure",
]);

const ThrownFailure = z.object({
  message: z.string(),
  applicationFailureInfo: z.object({ type: z.string().nullish() }),
});

/** The messages of a history's thrown failures that are neither their type nor a fixed text. */
function writtenMessages(node: unknown): string[] {
  if (typeof node !== "object" || node === null) return [];
  const failure = ThrownFailure.safeParse(node);
  const written =
    failure.success &&
    failure.data.message !== failure.data.applicationFailureInfo.type &&
    !FIXED_MESSAGES.has(failure.data.message);
  return [
    ...(written ? [failure.data.message] : []),
    ...Object.values(node).flatMap(writtenMessages),
  ];
}

function holdsText(value: unknown): boolean {
  return Array.isArray(value) ? value.some(holdsText) : typeof value === "string";
}

describe("recorded histories", () => {
  const files = readdirSync(DIR).filter((file) => file.endsWith(".history.json"));

  it.each(files)("%s holds no user-written field", (file) => {
    const history: unknown = JSON.parse(readFileSync(new URL(file, DIR), "utf8"));

    expect(payloadsOf(history).flatMap(contentFields)).toEqual([]);
    expect(writtenMessages(history)).toEqual([]);
  });

  it("reads a failure's message at any depth", () => {
    const cause = { message: "no skill brief", applicationFailureInfo: { type: "Error" } };

    expect(
      writtenMessages({ events: [{ failure: { message: "Activity task failed", cause } }] }),
    ).toEqual(["no skill brief"]);
  });

  it("takes a stage failure's closed detail, and no other", () => {
    expect(contentFields({ failure: { detail: "finish_provider_unavailable" } })).toEqual([]);
    for (const detail of ["/ok must be boolean", "finish_private_project_name"]) {
      expect(contentFields({ failure: { detail } })).toEqual(["detail"]);
    }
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
