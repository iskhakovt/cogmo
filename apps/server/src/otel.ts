// OpenTelemetry SDK init.
//
// Loaded as a Node import hook (`node --import ./otel.js dist/main.js`) so it
// runs before any instrumented module is resolved. ESM static imports are
// hoisted, so initializing OTel from the entrypoint's top-level imports is too
// late to patch http/undici/pino — the import hook is the supported pattern.
//
// Opt-in: when OTEL_EXPORTER_OTLP_ENDPOINT is unset we early-return without
// loading the SDK or any instrumentation modules. This keeps the default
// process lean (no extra ~10 MB RSS, no patching overhead) for users who
// don't want telemetry.

import { register } from "node:module";

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_SDK_DISABLED !== "true") {
  // Instrumentations patch a package when it is loaded, and `require` is the
  // only loader they see without help. The app is ESM, so `import pino` goes
  // through Node's ESM loader, and pino is only patched — and log lines only
  // gain `trace_id`/`span_id` — under OpenTelemetry's ESM loader hook. This
  // registers it before anything the app imports is resolved, as the
  // documented `--experimental-loader=@opentelemetry/instrumentation/hook.mjs`
  // flag would, without changing the command line.
  //
  // `include` limits the hook to the packages whose ESM imports an
  // instrumentation below has to patch. Loading this app's whole graph took
  // about 1.5 s and 50 MB of resident memory more with the list, the cost of
  // the hook's loader thread, and 3 s and 120 MB more with every module
  // wrapped. http and https stay out: the providers, Hindsight and Telegram
  // are reached through fetch, which undici instrumentation sees without a
  // hook, or through CommonJS `require`. A new instrumentation that patches a
  // package imported from ESM adds the package here.
  //
  // Node 26 prints a one-time DEP0205 warning for `module.register()`.
  // OpenTelemetry ships no hook for the in-thread `module.registerHooks()`
  // it recommends.
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url, {
    data: { include: ["pino"] },
  });

  // Opt into the GenAI semantic conventions before the SDK reads env.
  // The conventions are still Development stability — explicit opt-in
  // tells the contrib instrumentations to emit `gen_ai.*` attributes.
  if (!process.env.OTEL_SEMCONV_STABILITY_OPT_IN) {
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN = "gen_ai_latest_experimental";
  }

  // Log lines carry the trace context either way; sending them over OTLP
  // too is opt-in, with `OTEL_LOGS_EXPORTER=otlp`. A failed provider request
  // is logged with its whole payload, its URL and its headers, redacted only
  // for the names `llm/logging-fetch.ts` knows, so the collector gets logs
  // only when asked. The list is read as the SDK reads it, which takes a
  // blank one for its default, `otlp`.
  const logsExporters = (process.env.OTEL_LOGS_EXPORTER ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (logsExporters.length === 0) {
    process.env.OTEL_LOGS_EXPORTER = "none";
  }
  const sendLogs = logsExporters.length > 0 && !logsExporters.includes("none");

  const [
    { NodeSDK },
    { OTLPTraceExporter },
    { OTLPMetricExporter },
    { PeriodicExportingMetricReader },
    { HttpInstrumentation },
    { UndiciInstrumentation },
    { PinoInstrumentation },
    { RedactingSpanExporter },
  ] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/exporter-trace-otlp-proto"),
    import("@opentelemetry/exporter-metrics-otlp-proto"),
    import("@opentelemetry/sdk-metrics"),
    import("@opentelemetry/instrumentation-http"),
    import("@opentelemetry/instrumentation-undici"),
    import("@opentelemetry/instrumentation-pino"),
    import("./otel-redaction.js"),
  ]);

  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? "cogmo",
    // Telegram's Bot API carries the bot token in the URL path, which every
    // HTTP client span records; the wrapper redacts it, and drops every URL's
    // query, before anything is exported. Log lines get the same
    // redaction in `logger.ts`, ahead of instrumentation-pino's log export.
    traceExporter: new RedactingSpanExporter(new OTLPTraceExporter()),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
      }),
    ],
    instrumentations: [
      new HttpInstrumentation(),
      new UndiciInstrumentation(),
      // With no logs exporter, a record goes nowhere: pino isn't handed the
      // stream that parses each line into one.
      new PinoInstrumentation({ disableLogSending: !sendLogs }),
    ],
  });

  sdk.start();

  const shutdown = async () => {
    try {
      await sdk.shutdown();
    } catch (err) {
      console.error("OTel shutdown failed", err);
    }
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
