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

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_SDK_DISABLED !== "true") {
  // Instrumentations patch a package when it is loaded, and `require` is the
  // only loader they see without help. The app is ESM, so `import pino` goes
  // through Node's ESM loader, and pino is only patched — and log lines only
  // gain `trace_id`/`span_id` — under import-in-the-middle's loader hook,
  // which wraps the module for the instrumentation's `Hook()` to patch. This
  // registers it in-thread with `module.registerHooks()`, before anything the
  // app imports is resolved. The instrumentations import the same
  // import-in-the-middle, deduplicated in the lockfile; with another copy
  // their `Hook()` would never see the wrapped module.
  //
  // `include` limits the hook to the packages whose ESM imports an
  // instrumentation below has to patch; the in-thread hook reads only this
  // list, not the instrumentations' own. Loading this app's whole graph took
  // about 140 ms and 4 MB of resident memory more with it. http and https
  // stay out: the providers, Hindsight and Telegram are reached through
  // fetch, which undici instrumentation sees without a hook, or through
  // CommonJS `require`. A new instrumentation that patches a package
  // imported from ESM adds the package here.
  const { register, supportsSyncHooks } = await import("import-in-the-middle/register-hooks.mjs");
  if (supportsSyncHooks()) {
    register({ include: ["pino"] });
  } else {
    console.warn(
      `OTel: Node ${process.versions.node} can't run synchronous module hooks; log lines carry no trace ids`,
    );
  }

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

  // The SDK's process detector puts the whole command line on every export's
  // resource, and `cogmo provider add` takes an API key as an argument. The
  // default leaves that detector out and keeps the SDK's order for the rest,
  // in which `env` comes last, so `OTEL_RESOURCE_ATTRIBUTES` wins. The SDK
  // reads a blank value as unset.
  if (!process.env.OTEL_NODE_RESOURCE_DETECTORS?.trim()) {
    process.env.OTEL_NODE_RESOURCE_DETECTORS = "serviceinstance,host,os,env";
  }

  const [
    { NodeSDK },
    { OTLPTraceExporter },
    { OTLPMetricExporter },
    { PeriodicExportingMetricReader },
    { HttpInstrumentation },
    { UndiciInstrumentation },
    { PinoInstrumentation },
    { incomingSpanAttributes, RedactingSpanExporter },
    { isUntracedRequest },
  ] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/exporter-trace-otlp-proto"),
    import("@opentelemetry/exporter-metrics-otlp-proto"),
    import("@opentelemetry/sdk-metrics"),
    import("@opentelemetry/instrumentation-http"),
    import("@opentelemetry/instrumentation-undici"),
    import("@opentelemetry/instrumentation-pino"),
    import("./otel-redaction.js"),
    import("./util/untraced-server.js"),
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
      new HttpInstrumentation({
        startIncomingSpanHook: incomingSpanAttributes,
        // Ignoring a request suppresses tracing in all its handling, so what
        // the egress proxy sends on for a skill has no span and no `traceparent`.
        ignoreIncomingRequestHook: isUntracedRequest,
      }),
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
