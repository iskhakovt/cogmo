import { context, createContextKey } from "@opentelemetry/api";

/** Registered by name, so `otel.ts`, a bundle of its own, reads the same key. */
const UNTRACED = createContextKey("cogmo.untraced");

/** Runs `work` with no span, and no trace context, for the HTTP requests it makes. */
export function runUntraced<T>(work: () => T): T {
  return context.with(context.active().setValue(UNTRACED, true), work);
}

/** Whether `runUntraced` is around the caller: `HttpInstrumentation`'s `ignoreOutgoingRequestHook`. */
export function isUntraced(): boolean {
  return context.active().getValue(UNTRACED) === true;
}
