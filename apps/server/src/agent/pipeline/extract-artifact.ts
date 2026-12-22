/**
 * Convert an agentic stage's final reply into the typed artifact its
 * envelope declares. `text` is the reply itself. `json` is one tools-free
 * call that restates the result as JSON matching the compiler-emitted JSON
 * Schema, checked with ajv and retried once with the validation errors fed
 * back — the same repair shape as `chatTyped`, which can't be used directly
 * because the schema here is user-shaped JSON Schema, not a Zod type.
 *
 * The schema travels in the prompt, not as `responseFormat`: it is
 * user-written JSON Schema in any draft ajv takes, which each provider's
 * structured output takes only in part, and ajv is the authority on the
 * result.
 *
 * The agent loop itself can't produce the JSON: a stage that uses tools
 * needs them until its last iteration.
 */

import { err, ok, type Result } from "neverthrow";
import { stringifyWellFormedJson } from "../../db/helpers.js";
import { extractText } from "../../llm/content.js";
import type { LlmProvider } from "../../llm/provider.js";
import type { Message } from "../../llm/types.js";
import { compileOutputSchema } from "./output-schema.js";
import { JsonArtifactValueSchema, type StageArtifact } from "./run-types.js";
import type { StageOutput } from "./types.js";

/** One initial attempt plus this many feedback retries. */
const JSON_ARTIFACT_RETRIES = 1;

/** Nesting past which a reply is refused: far beyond any real result, well below what `jsonb` takes. */
const MAX_JSON_DEPTH = 1_000;

export interface ArtifactExtractionError {
  kind: "artifact_invalid";
  detail: string;
}

export async function extractStageArtifact(args: {
  output: StageOutput | undefined;
  finalText: string;
  provider: Pick<LlmProvider, "chat">;
  model: string;
  stageId: string;
}): Promise<Result<StageArtifact | null, ArtifactExtractionError>> {
  const { output, finalText } = args;
  if (output === undefined) return ok(null);
  if (output.kind === "text") return ok({ kind: "text", text: finalText });
  if (output.kind !== "json") {
    // Rejected before the run starts (see `findUnsupportedFeatures`); reaching
    // here means a caller skipped that check.
    return err({ kind: "artifact_invalid", detail: `unsupported output kind "${output.kind}"` });
  }

  const compiled = compileOutputSchema(output.schema);
  if (compiled.isErr()) {
    return err({ kind: "artifact_invalid", detail: `output schema ${compiled.error}` });
  }
  const validate = compiled.value;
  const messages: Message[] = [
    {
      role: "user",
      content:
        "Convert this pipeline stage result into a JSON object matching the JSON Schema below. " +
        "Use only information present in the result. Reply with the JSON object only.\n\n" +
        `<schema>\n${JSON.stringify(output.schema)}\n</schema>\n\n<result>\n${finalText}\n</result>`,
    },
  ];

  let lastDetail = "";
  for (let attempt = 0; attempt <= JSON_ARTIFACT_RETRIES; attempt++) {
    const response = await args.provider.chat({
      model: args.model,
      system: "You extract structured data from text. Reply with a single JSON object only.",
      messages,
    });
    const text = extractText(response.content);

    const parsed = parseObject(text);
    const refused = unstorable(parsed);
    if (parsed === null) {
      lastDetail = "reply was not a JSON object";
    } else if (refused !== null) {
      // Ahead of the validator, whose errors can quote a key into the stored detail.
      lastDetail = `the JSON ${refused}`;
    } else {
      const stored = asStored(parsed);
      if (validate(stored)) return ok({ kind: "json", value: stored });
      lastDetail = (validate.errors ?? [])
        .map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`)
        .join("; ");
    }
    messages.push(
      { role: "assistant", content: text },
      {
        role: "user",
        content: `That does not match the schema: ${lastDetail}. Reply with a corrected JSON object only.`,
      },
    );
  }
  return err({ kind: "artifact_invalid", detail: lastDetail });
}

/** Parse a reply that may wrap its JSON object in a Markdown code fence. */
function parseObject(text: string): Record<string, unknown> | null {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  try {
    const value: unknown = JSON.parse(fenced?.[1] ?? text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return Object.fromEntries(Object.entries(value));
  } catch {
    return null;
  }
}

/**
 * `value` as the `stage_outputs` column reads it back, through its schema and
 * its encoding, so what is validated is what a later stage gets.
 */
function asStored(value: Record<string, unknown>): Record<string, unknown> {
  const encoded = stringifyWellFormedJson(JsonArtifactValueSchema.parse(value), "stage_outputs");
  return JsonArtifactValueSchema.parse(JSON.parse(encoded));
}

/**
 * Why Postgres can't store `value`, null when it can: its write would throw,
 * and each retry would bill the conversion again. Walks without recursion.
 */
function unstorable(value: unknown): string | null {
  const pending: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, depth } = next;
    if (depth > MAX_JSON_DEPTH) return `nests more than ${MAX_JSON_DEPTH} levels deep`;
    if (typeof node === "string" && node.includes("\0")) return "holds a null character";
    if (typeof node !== "object" || node === null) continue;
    if (Object.keys(node).some((key) => key.includes("\0"))) return "holds a null character";
    for (const child of Object.values(node)) pending.push({ node: child, depth: depth + 1 });
  }
  return null;
}
