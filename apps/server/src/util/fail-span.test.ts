import { SpanStatusCode, trace } from "@opentelemetry/api";
import { APICallError, RetryError } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { type OtelHarness, setupOtelHarness } from "../test/otel-harness.js";
import { failSpan } from "./fail-span.js";
import { ClassifiedError } from "./loggable-error.js";

const MARKER = "SENTINEL quoted text";

/** Named as postgres-js's: the class is what marks a SQLSTATE and a constraint as the server's. */
class PostgresError extends Error {}

function apiCallError(): APICallError {
  return new APICallError({
    message: MARKER,
    url: "https://provider.test/images",
    requestBodyValues: { prompt: MARKER },
    statusCode: 503,
    responseBody: MARKER,
  });
}

describe("failSpan", () => {
  let harness: OtelHarness;
  beforeAll(() => {
    harness = setupOtelHarness();
  });
  beforeEach(async () => {
    await harness.reset();
  });
  afterAll(async () => {
    await harness.shutdown();
  });

  it.each([
    {
      label: "a classified error's kind and status",
      error: new ClassifiedError(MARKER, "auth", 401),
      attributes: { "error.type": "401", "cogmo.error.kind": "auth" },
      exception: "ClassifiedError",
      message: "ClassifiedError (HTTP 401)",
    },
    {
      label: "a network code under the error's class",
      error: Object.assign(new TypeError(MARKER), { code: "ECONNRESET" }),
      attributes: { "error.type": "TypeError", "cogmo.error.code": "ECONNRESET" },
      exception: "TypeError",
      message: "TypeError",
    },
    {
      label: "a statement's SQLSTATE and constraint",
      error: Object.assign(new PostgresError(MARKER), {
        code: "23505",
        constraint_name: "messages_key",
      }),
      attributes: {
        "error.type": "PostgresError",
        "cogmo.error.code": "23505",
        "cogmo.error.constraint": "messages_key",
      },
      exception: "PostgresError",
      message: "PostgresError",
    },
    {
      label: "the status of the last error the AI SDK retried",
      error: new RetryError({
        message: MARKER,
        reason: "maxRetriesExceeded",
        errors: [new Error(MARKER), apiCallError()],
      }),
      attributes: { "error.type": "503" },
      exception: "RetryError",
      message: "RetryError (HTTP 503)",
    },
  ])("records $label, not the message", ({ error, attributes, exception, message }) => {
    const span = trace.getTracer("test").startSpan("work");
    failSpan(span, error);
    span.end();

    const finished = expectDefined(harness.getSpans()[0], "span");
    expect(JSON.stringify([finished.attributes, finished.events, finished.status])).not.toContain(
      "SENTINEL",
    );
    expect(finished.attributes).toEqual(attributes);
    expect(finished.status).toEqual({ code: SpanStatusCode.ERROR, message });
    expect(finished.events[0]?.attributes).toMatchObject({ "exception.type": exception });
  });
});
