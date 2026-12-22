import { createRequire } from "node:module";
import { connect } from "node:net";
import { trace } from "@opentelemetry/api";
import { logger } from "../logger.js";

/**
 * The app entry `otel.test.ts` bundles beside `otel.js` and runs under
 * `node --import ./otel.js`: one line, logged through `logger.ts` inside an
 * active span, carrying a Telegram Bot API URL whose synthetic token the
 * test expects redacted. Before it, the probe answers one Direct session
 * close, whose address the test expects off the server span. It then stops
 * the way a container does, on SIGTERM, which `otel.ts` answers by flushing
 * the span and the log record.
 */

// Loaded through `require`, which is what instrumentation-http patches.
const http: typeof import("node:http") = createRequire(import.meta.url)("node:http");
const server = http.createServer((_req, res) => res.end());
await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
const bound = server.address();
if (bound === null || typeof bound === "string") throw new Error("expected a TCP address");
// Over a bare socket: an HTTP client's own span would record the URL it calls.
await new Promise<void>((closed, failed) => {
  const socket = connect(bound.port, "127.0.0.1");
  socket.on("error", failed).on("close", () => closed());
  socket.resume();
  socket.write(
    "DELETE /api/direct/sessions/private-chat HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
  );
});
server.close();

trace.getTracer("otel-pino-probe").startActiveSpan("probe", (span) => {
  logger.info(
    { url: "https://api.telegram.org/bot123456789:AAFake-TokenForTests_0123456789abcdef/getMe" },
    "inside span",
  );
  span.end();
});
// A signal handle doesn't keep the process alive, so without the timer it
// could exit before the signal is handled. The listener lets go of it once
// `otel.ts`'s own listener has started the flush, whose requests then hold
// the process until they finish.
const running = setInterval(() => {}, 60_000);
process.once("SIGTERM", () => clearInterval(running));
process.kill(process.pid, "SIGTERM");
