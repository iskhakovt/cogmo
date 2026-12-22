import { type Span, SpanStatusCode } from "@opentelemetry/api";
import { loggableError } from "./loggable-error.js";

/**
 * Mark `span` failed on `error` with `loggableError`'s fields: an error's
 * message can quote a user, a prompt or a provider's reply, and spans are
 * exported. `error.type` is the HTTP status, or the error's class without one.
 */
export function failSpan(span: Span, error: unknown): void {
  const { name, type, code, status, constraint, frames } = loggableError(error);
  span.setAttributes({
    "error.type": status === undefined ? name : String(status),
    ...(type !== undefined && { "cogmo.error.kind": type }),
    ...(code !== undefined && { "cogmo.error.code": String(code) }),
    ...(constraint !== undefined && { "cogmo.error.constraint": constraint }),
  });
  span.recordException({
    name,
    ...(frames !== undefined && { stack: [name, ...frames].join("\n    ") }),
  });
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: status === undefined ? name : `${name} (HTTP ${status})`,
  });
}
