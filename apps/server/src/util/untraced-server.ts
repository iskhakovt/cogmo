import type { IncomingMessage, Server } from "node:http";

/**
 * Marks an HTTP server whose requests telemetry must not see. `otel.ts` is a
 * bundle of its own, loaded before the app, so the mark is a registered
 * symbol on the server rather than a module's state.
 */
const UNTRACED = Symbol.for("cogmo.untraced-server");

/** No span for `server`'s requests, nor for anything their handling does. */
export function markUntraced(server: Server): void {
  Object.defineProperty(server, UNTRACED, { value: true });
}

/** `HttpInstrumentation`'s `ignoreIncomingRequestHook`. */
export function isUntracedRequest({ socket }: IncomingMessage): boolean {
  // Node sets a connection's `server` as it hands it to its HTTP parser.
  return "server" in socket && Object.hasOwn(Object(socket.server), UNTRACED);
}
