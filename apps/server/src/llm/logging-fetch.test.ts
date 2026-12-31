import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../test/assertions.js";
import { withFailureLogging } from "./logging-fetch.js";

const SECRET = "SENTINEL";
const URL_WITH_KEY = `https://example.test/v1/messages?key=${SECRET}`;

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Send `body` through a wrapped fetch that answers with `respond`, and return what was logged. */
async function failWith(respond: () => Promise<Response>, body?: BodyInit) {
  const log = mock<Logger>();
  const wrapped = withFailureLogging(vi.fn<typeof fetch>(respond), log, "acme");
  const outcome = await wrapped(URL_WITH_KEY, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${SECRET}`, "api-key": SECRET },
    ...(body !== undefined && { body }),
  }).catch((error: unknown) => error);
  expect(log.error).toHaveBeenCalledOnce();
  const [fields, message] = expectDefined(vi.mocked(log.error).mock.calls[0], "log.error call");
  return { outcome, fields: fields as unknown, message, line: JSON.stringify(fields) };
}

const PARAMETERS = { type: "object", description: SECRET };

describe("withFailureLogging", () => {
  it("logs nothing for a response that is OK, and passes the request through", async () => {
    const inner = vi.fn<typeof fetch>(async () => jsonResponse(200, { ok: true }));
    const log = mock<Logger>();
    const init = { method: "POST", body: "{}" };

    const res = await withFailureLogging(inner, log, "acme")("https://example.test/v1", init);

    expect(await res.json()).toEqual({ ok: true });
    expect(log.error).not.toHaveBeenCalled();
    expect(inner).toHaveBeenCalledExactlyOnceWith("https://example.test/v1", init);
  });

  it("describes a failed Anthropic request without its content", async () => {
    const body = JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      max_tokens: 1024,
      system: [{ type: "text", text: SECRET }],
      messages: [
        { role: "user", content: SECRET },
        { role: "assistant", content: [{ type: "text", text: SECRET }] },
      ],
      tools: [{ name: "web_search", description: SECRET, input_schema: PARAMETERS }],
      thinking: { type: "adaptive", note: SECRET },
      output_config: { effort: "high", format: { type: "json_schema", schema: PARAMETERS } },
      metadata: { user_id: SECRET },
    });
    const reply = {
      type: "error",
      error: { type: "invalid_request_error", message: `bad prompt: ${SECRET}` },
    };

    const { fields, message, line } = await failWith(
      async () => jsonResponse(400, reply, { "request-id": "req_011" }),
      body,
    );

    expect(message).toBe("llm request failed");
    expect(fields).toEqual({
      providerName: "acme",
      url: "https://example.test/v1/messages",
      method: "POST",
      request: {
        bytes: Buffer.byteLength(body),
        messageCount: 2,
        toolNames: ["web_search"],
        params: {
          model: "claude-opus-5-6",
          stream: true,
          max_tokens: 1024,
          thinking: { type: "adaptive" },
          output_config: { effort: "high", format: { type: "json_schema" } },
        },
        otherParams: ["system", "metadata"],
      },
      status: 400,
      requestId: "req_011",
      providerCode: "invalid_request_error",
      responseBytes: Buffer.byteLength(JSON.stringify(reply)),
    });
    expect(line).not.toContain(SECRET);
  });

  it("describes a failed Chat Completions request without its content", async () => {
    const { fields, line } = await failWith(
      async () =>
        jsonResponse(
          400,
          { error: { message: SECRET, code: "unsupported_value", type: SECRET, param: SECRET } },
          { "x-request-id": "3f2a-77" },
        ),
      JSON.stringify({
        model: "gpt",
        max_completion_tokens: 10,
        temperature: 0.2,
        reasoning_effort: "none",
        messages: [{ role: "system", content: SECRET }],
        tools: [{ type: "function", function: { name: "recall", parameters: PARAMETERS } }],
        response_format: {
          type: "json_schema",
          json_schema: { name: "facts", schema: PARAMETERS },
        },
        venice_parameters: { character: SECRET },
      }),
    );

    expect(fields).toMatchObject({
      request: {
        messageCount: 1,
        toolNames: ["recall"],
        params: {
          model: "gpt",
          max_completion_tokens: 10,
          temperature: 0.2,
          reasoning_effort: "none",
          response_format: { type: "json_schema", json_schema: { name: "facts" } },
        },
        otherParams: ["venice_parameters"],
      },
      requestId: "3f2a-77",
      providerCode: "unsupported_value",
    });
    expect(line).not.toContain(SECRET);
  });

  it.each([
    ["a code the provider doesn't document", { error: { code: SECRET, type: SECRET } }],
    ["an error that is only text", { error: SECRET }],
    ["a body that is only text", SECRET],
  ])("leaves out %s", async (_label, reply) => {
    const { fields, line } = await failWith(
      async () => jsonResponse(422, reply, { "x-request-id": `${SECRET} in a sentence` }),
      "{}",
    );

    expect(fields).toMatchObject({ status: 422 });
    expect(fields).not.toHaveProperty("providerCode");
    expect(fields).not.toHaveProperty("requestId");
    expect(line).not.toContain(SECRET);
  });

  it.each([
    ["a body that isn't JSON", `not json ${SECRET}`],
    ["a JSON body of no known shape", JSON.stringify([SECRET])],
    ["a field of the wrong type", JSON.stringify({ model: { text: SECRET } })],
  ])("logs only the size of %s", async (_label, body) => {
    const { fields, line } = await failWith(async () => jsonResponse(500, {}), body);

    expect(fields).toMatchObject({ status: 500, request: { bytes: Buffer.byteLength(body) } });
    expect(line).not.toContain(SECRET);
  });

  it.each([
    [
      "Anthropic",
      (wrapped: typeof fetch) =>
        new Anthropic({ apiKey: "k", maxRetries: 0, fetch: wrapped }).beta.messages.create({
          model: "m",
          max_tokens: 1,
          messages: [{ role: "user", content: SECRET }],
        }),
    ],
    [
      "OpenAI",
      (wrapped: typeof fetch) =>
        new OpenAI({ apiKey: "k", maxRetries: 0, fetch: wrapped }).chat.completions.create({
          model: "m",
          messages: [{ role: "user", content: SECRET }],
        }),
    ],
  ])("reads the request as the %s SDK sends it", async (_label, send) => {
    const log = mock<Logger>();
    const wrapped = withFailureLogging(async () => jsonResponse(400, {}), log, "acme");

    await expect(send(wrapped)).rejects.toMatchObject({ status: 400 });

    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: "POST",
        request: expect.objectContaining({
          messageCount: 1,
          params: expect.objectContaining({ model: "m" }),
        }),
      }),
      "llm request failed",
    );
  });

  it("logs a request with no body", async () => {
    const { fields } = await failWith(async () => jsonResponse(404, {}));

    expect(fields).toMatchObject({ method: "GET", status: 404, request: null });
  });

  it("logs a thrown error without its text, and rethrows it", async () => {
    const cause = Object.assign(new Error(SECRET), { code: "ECONNREFUSED" });
    const thrown = new TypeError(`fetch failed: ${SECRET}`, { cause });

    const { outcome, fields, message, line } = await failWith(async () => {
      throw thrown;
    }, "{}");

    expect(outcome).toBe(thrown);
    expect(message).toBe("llm request threw");
    expect(fields).toMatchObject({ err: { name: "TypeError", code: "ECONNREFUSED" } });
    expect(line).not.toContain(SECRET);
  });

  it("leaves the response body for the caller to read", async () => {
    const { outcome } = await failWith(
      async () => jsonResponse(429, { error: { code: "rate_limit_exceeded" } }),
      "{}",
    );

    if (!(outcome instanceof Response)) throw new Error("expected a response");
    expect(await outcome.json()).toEqual({ error: { code: "rate_limit_exceeded" } });
  });

  it("stops reading a response past the limit, and lets the caller cancel it", async () => {
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const cancelled = vi.fn();
    const endless = new ReadableStream<Uint8Array>({
      cancel: cancelled,
      pull: (controller) => {
        if (sent < 3) controller.enqueue(chunk);
        sent += 1;
      },
    });

    const { outcome, fields } = await failWith(async () => new Response(endless, { status: 503 }));

    expect(fields).toMatchObject({ status: 503, responseBytes: null });
    if (!(outcome instanceof Response)) throw new Error("expected a response");
    // What an SDK does before a retry: it settles once both copies are cancelled.
    await outcome.body?.cancel();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("logs the failure and returns the response when its body can't be read", async () => {
    const { outcome, fields } = await failWith(
      async () =>
        new Response(new ReadableStream({ start: (c) => c.error(new Error(`reset ${SECRET}`)) }), {
          status: 502,
        }),
      "{}",
    );

    expect(outcome).toBeInstanceOf(Response);
    expect(fields).toMatchObject({ status: 502, responseBytes: null });
  });
});
