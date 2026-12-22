// The worker entry alone: the package's root loads the OpenTelemetry SDK, which
// `otel.ts` keeps out of a process with no telemetry.
import { OpenTelemetryActivityInboundInterceptor } from "@temporalio/interceptors-opentelemetry-v2/lib/worker";
import type { ActivityInterceptorsFactory } from "@temporalio/worker";

/**
 * One span per activity attempt, `RunActivity:<activity>`, holding the
 * workflow, run and activity ids. It is active while the attempt runs, so the
 * model and memory calls' spans nest under it and log lines carry its trace
 * id. A failed attempt's span records the error it sees, message included, so
 * it goes outside `scrubActivityFailures`. The span ends when the activity
 * returns, so a result the SDK then fails to encode still reads as a success.
 */
export const traceActivityAttempts: ActivityInterceptorsFactory = (ctx) => ({
  inbound: new OpenTelemetryActivityInboundInterceptor(ctx),
});
