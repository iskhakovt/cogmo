/**
 * `fetch` wrapper that logs what diagnoses a failed LLM call. The request's
 * content and the provider's error message, which can quote it, stay out: every
 * value logged is allowlisted here, and another top-level field of the request
 * shows as its name.
 *
 * Both SDKs take a `{ fetch }` option, the one point that sees the request
 * and the response of every attempt, the SDK's own retries included. An error
 * event inside a 200 stream never reaches it: the caller of the stream logs that.
 */

import type { Logger } from "pino";
import * as R from "remeda";
import { z } from "zod";
import { loggableError } from "../util/loggable-error.js";
import { providerErrorCode } from "./provider-error-code.js";

/**
 * The request fields logged with their values, which the adapters or the
 * operator's model settings choose. An object keeps only the keys named here.
 */
const LoggedParams = z.object({
  model: z.string(),
  stream: z.boolean(),
  max_tokens: z.number(),
  max_completion_tokens: z.number(),
  temperature: z.number(),
  reasoning_effort: z.string(),
  thinking: z.object({ type: z.string() }),
  output_config: z.object({ effort: z.string(), format: z.object({ type: z.string() }) }).partial(),
  response_format: z.object({
    type: z.string(),
    json_schema: z.object({ name: z.string() }).optional(),
  }),
});

/** A tool as Anthropic takes it, or as Chat Completions does. */
const ToolSchema = z.union([
  z.object({ name: z.string() }).transform((tool) => tool.name),
  z.object({ function: z.object({ name: z.string() }) }).transform((tool) => tool.function.name),
]);

/** How much of an error response is read for its code. */
const MAX_ERROR_BYTES = 100 * 1024;
const REQUEST_ID_HEADERS = ["request-id", "x-request-id"] as const;
const REQUEST_ID = /^[\w-]{1,128}$/;

/**
 * Wrap a `fetch` so that failed LLM requests are logged:
 * `new OpenAI({ fetch: withFailureLogging(fetch, log, "openrouter") })`.
 */
export function withFailureLogging(
  baseFetch: typeof fetch,
  log: Logger,
  providerName: string,
): typeof fetch {
  return async (input, init) => {
    const describe = () => ({
      providerName,
      url: withoutQuery(String(input)),
      method: init?.method ?? "GET",
      request: describeRequest(init?.body),
    });
    let res: Response;
    try {
      res = await baseFetch(input, init);
    } catch (err) {
      log.error({ ...describe(), err: loggableError(err) }, "llm request threw");
      throw err;
    }
    if (!res.ok) {
      log.error({ ...describe(), ...(await describeResponse(res)) }, "llm request failed");
    }
    return res;
  };
}

/** An operator's base URL can carry a key in its query. */
function withoutQuery(url: string): string {
  const parsed = URL.parse(url);
  return parsed === null ? "invalid" : `${parsed.origin}${parsed.pathname}`;
}

/** The request without its content; null when it has no body. Both SDKs send a JSON string. */
function describeRequest(body: RequestInit["body"]) {
  if (typeof body !== "string") return null;
  const bytes = Buffer.byteLength(body);
  const fields = z.record(z.string(), z.unknown()).safeParse(parseJson(body));
  if (!fields.success) return { bytes };
  const { messages, tools, ...params } = fields.data;
  const logged = R.pickBy(
    R.mapValues(LoggedParams.shape, (schema, key) => schema.safeParse(params[key]).data),
    R.isDefined,
  );
  return {
    bytes,
    messageCount: Array.isArray(messages) ? messages.length : undefined,
    toolNames: Array.isArray(tools)
      ? tools.map((tool) => ToolSchema.safeParse(tool).data ?? "unknown")
      : undefined,
    params: logged,
    otherParams: Object.keys(params).filter((key) => !(key in logged)),
  };
}

/** The response's status, request id, documented error code and size. The caller still reads its body. */
async function describeResponse(res: Response) {
  const text = await readBounded(res.clone());
  const requestId = REQUEST_ID_HEADERS.map((name) => res.headers.get(name)).find(
    (id) => id !== null && REQUEST_ID.test(id),
  );
  const providerCode = text === null ? undefined : providerErrorCode({ data: parseJson(text) });
  return {
    status: res.status,
    ...(requestId !== undefined && { requestId }),
    ...(providerCode !== undefined && { providerCode }),
    responseBytes: text === null ? null : Buffer.byteLength(text),
  };
}

/**
 * The body of a cloned response; null when it breaks off or passes
 * `MAX_ERROR_BYTES`. The cancel isn't awaited: a clone's settles only once the
 * other copy is cancelled too, which is up to the caller.
 */
async function readBounded({ body }: Response): Promise<string | null> {
  if (body === null) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for await (const chunk of body.values({ preventCancel: true })) {
      bytes += chunk.byteLength;
      if (bytes > MAX_ERROR_BYTES) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString();
  } catch {
    return null;
  } finally {
    body.cancel().catch(() => {});
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
