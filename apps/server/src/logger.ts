import type { EventEmitter } from "node:events";
import pino from "pino";
import { isDatabaseError, loggableError } from "./util/loggable-error.js";
import {
  literalSecretPattern,
  redactLiterals,
  redactSecretsInText,
} from "./util/redact-secrets.js";

// Bootstrap-tier code: read `process.env` directly to keep the logger
// independent of the typed env. Anything that imports `env-bootstrap.ts`
// pulls in Zod validation at module load; for a leaf as widely-imported
// as `logger`, that means a misconfigured env (typo'd NODE_ENV, missing
// var) crashes logging — which then masks the real error. Reading raw
// keeps the logger booting under any env state. Pino itself rejects
// malformed `level` strings at runtime, so we still fail fast on a typo.
//
// Symmetric to `with-retry.ts` which reads `process.env.RETRY_DISABLED`
// raw for the same reason.

export type LogStream = "stdout" | "stderr";

const FILE_DESCRIPTORS: Readonly<Record<LogStream, number>> = { stdout: 1, stderr: 2 };

/** A stream the router opens. Pino hands a transport its config as an event on it. */
export interface LogSink extends pino.DestinationStream, Pick<EventEmitter, "emit"> {}

/**
 * A destination that opens its stream when one is selected or, failing that,
 * on the first line, so an entrypoint can choose the stream after modules
 * holding `logger` have loaded.
 */
export interface LogRouter extends pino.DestinationStream {
  /** Opens `stream` for every line; throws if a stream is already open or `stream` fails to open. */
  select(stream: LogStream): void;
  /** Pino emits its config here when the logger is built; the stream receives it once open. */
  emit(event: string, ...args: unknown[]): void;
}

/** `unselected` is the stream the first line opens when none was selected. */
export function createLogRouter(
  open: (stream: LogStream) => LogSink,
  unselected: LogStream,
): LogRouter {
  const emitted: Array<readonly [string, unknown[]]> = [];
  let opened: { stream: LogStream; sink: LogSink } | undefined;

  function openSink(stream: LogStream): LogSink {
    const sink = open(stream);
    for (const [event, args] of emitted) sink.emit(event, ...args);
    opened = { stream, sink };
    return sink;
  }

  return {
    select(stream) {
      if (opened !== undefined) throw new Error(`log stream already open on ${opened.stream}`);
      openSink(stream);
    },
    write(line) {
      (opened?.sink ?? openSink(unselected)).write(line);
    },
    emit(event, ...args) {
      if (opened === undefined) emitted.push([event, args]);
      else opened.sink.emit(event, ...args);
    },
  };
}

const router = createLogRouter(openLogStream, "stdout");

export const logger = createLogger(router);

/**
 * Open the stream `logger` writes to, before its first line. A stream that
 * can't open (pino-pretty missing outside production) fails here, once, at
 * startup. A process that never calls it opens stdout on its first line.
 */
export function sendLogsTo(stream: LogStream): void {
  router.select(stream);
}

/** Secrets known only at runtime, masked by value in every line before the shapes. */
const runtimeSecrets = new Map<string, RegExp>();

/** Below this, masking by value would hit unrelated text, and no real credential is this short. */
const MIN_MASKED_SECRET_LENGTH = 16;

/**
 * Mask `secret` in every line written from here on, by any logger
 * `createLogger` builds: raw, or percent-encoded as `literalSecretPattern`
 * matches it. For a credential an upstream error can echo bare, such as a
 * channel's bot token from a custom Bot API server (design/liveness.md →
 * Surface). Lines are matched after JSON serialization, so a secret should
 * hold no character JSON escapes; one shorter than `MIN_MASKED_SECRET_LENGTH`
 * is not masked.
 */
export function maskInLogs(secret: string): void {
  if (secret.length < MIN_MASKED_SECRET_LENGTH || runtimeSecrets.has(secret)) return;
  runtimeSecrets.set(secret, literalSecretPattern(secret));
}

/** The registered secrets first: a shape stops at a percent-encoded `-` or `_` and would leave the rest. */
function redactLine(line: string): string {
  return redactSecretsInText(redactLiterals(line, runtimeSecrets.values()));
}

type LogArgs = Parameters<NonNullable<NonNullable<pino.LoggerOptions["hooks"]>["logMethod"]>>[0];

const standardErr: pino.SerializerFn = pino.stdSerializers.err;

/**
 * pino's `err` serializer, but a database error is written as `loggableError`
 * reads it: Drizzle's message quotes the statement's parameters, the server's
 * `detail` the row, and either can sit under another error.
 */
function serializeErr(err: unknown): unknown {
  return isDatabaseError(err) ? loggableError(err) : standardErr(err);
}

/**
 * Gives a line logged with only a database error a message: pino would copy
 * the error's own into `msg`, ahead of the serializer.
 */
function supplyMessage(this: pino.Logger, args: LogArgs, method: pino.LogFn): void {
  const [fields, message] = args;
  if (message === undefined && takesErrorMessage(fields)) {
    method.call(this, fields, "error text withheld");
    return;
  }
  method.apply(this, args);
}

/** Whether pino would take `msg` from a database error: `fields` itself, or its `err`. */
function takesErrorMessage(fields: unknown): boolean {
  if (fields instanceof Error) return isDatabaseError(fields);
  if (typeof fields !== "object" || fields === null || !("err" in fields)) return false;
  return !("msg" in fields && fields.msg !== undefined) && isDatabaseError(fields.err);
}

/**
 * Build a logger with cogmo's options, writing to `destination`.
 *
 * Every line passes through the `maskInLogs` secrets, then
 * `redactSecretsInText`, on its way to `destination`, after serialization: a
 * Telegram Bot API URL carries the bot token in its path, and node-fetch puts
 * that URL in its error messages, which pino's `err` serializer reaches
 * through grammY's `HttpError.error`. Redacting the serialized line covers
 * every field and nesting depth, and every sink —
 * `destination` and, when telemetry is on, instrumentation-pino's OTLP log
 * stream, which receives the same post-hook line.
 */
export function createLogger(destination: pino.DestinationStream): pino.Logger {
  return pino(
    {
      level: process.env.LOG_LEVEL ?? "info",
      serializers: { err: serializeErr },
      hooks: { streamWrite: redactLine, logMethod: supplyMessage },
    },
    destination,
  );
}

/** JSON lines in production; pino-pretty, in its worker thread, everywhere else. */
function openLogStream(stream: LogStream): LogSink {
  const fd = FILE_DESCRIPTORS[stream];
  if (process.env.NODE_ENV === "production") return pino.destination(fd);
  return pino.transport({ target: "pino-pretty", options: { destination: fd } });
}
