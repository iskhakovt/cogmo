import { trace } from "@opentelemetry/api";
import { logger } from "../logger.js";

/**
 * The app entry `otel.test.ts` bundles beside `otel.js` and runs under
 * `node --import ./otel.js`: one line, logged through `logger.ts` inside an
 * active span, carrying a Telegram Bot API URL whose synthetic token the
 * test expects redacted. It then stops the way a container does, on SIGTERM,
 * which `otel.ts` answers by flushing the span and the log record.
 */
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
