/**
 * The process's Temporal runtime and its one connection, which backs both
 * the worker and the client.
 */

import { Client } from "@temporalio/client";
import type { LogLevel, LogMetadata, Logger as TemporalLogger } from "@temporalio/common";
import {
  makeTelemetryFilterString,
  NativeConnection,
  Runtime,
  type TLSConfig,
} from "@temporalio/worker";
import type { Logger } from "pino";

const LEVELS: Record<LogLevel, "trace" | "debug" | "info" | "warn" | "error"> = {
  TRACE: "trace",
  DEBUG: "debug",
  INFO: "info",
  WARN: "warn",
  ERROR: "error",
};

/** The SDK's logger interface over pino, its `error` metadata under pino's `err` serializer. */
export function temporalLogger(logger: Logger): TemporalLogger {
  const log = (level: LogLevel, message: string, meta?: LogMetadata) => {
    const { error, ...rest } = meta ?? {};
    if (error === undefined) return logger[LEVELS[level]](rest, message);
    // biome-ignore lint/plugin/no-raw-logged-error: the SDK's own errors (a connection, a workflow task's nondeterminism) need their text, and an activity's throw reaches it scrubbed
    logger[LEVELS[level]]({ ...rest, err: error }, message);
  };
  return {
    log,
    trace: (message, meta) => log("TRACE", message, meta),
    debug: (message, meta) => log("DEBUG", message, meta),
    info: (message, meta) => log("INFO", message, meta),
    warn: (message, meta) => log("WARN", message, meta),
    error: (message, meta) => log("ERROR", message, meta),
  };
}

let runtimeInstalled = false;

/**
 * Install the SDK's process-wide runtime once, before any connection: SDK and
 * core logs go to pino, and the SDK handles no signals, since cogmo owns
 * shutdown.
 */
function installRuntime(logger: Logger): void {
  if (runtimeInstalled) return;
  Runtime.install({
    logger: temporalLogger(logger),
    shutdownSignals: [],
    telemetryOptions: {
      logging: { forward: {}, filter: makeTelemetryFilterString({ core: "WARN" }) },
    },
  });
  runtimeInstalled = true;
}

export interface TemporalConnection {
  connection: NativeConnection;
  client: Client;
  namespace: string;
  close(): Promise<void>;
}

export async function connectTemporal(options: {
  address: string;
  namespace: string;
  /** From `temporalTlsOptions`; `null` connects in plaintext. */
  tls: TLSConfig | null;
  logger: Logger;
}): Promise<TemporalConnection> {
  installRuntime(options.logger);
  const connection = await NativeConnection.connect({
    address: options.address,
    tls: options.tls,
  });
  const client = new Client({ connection, namespace: options.namespace });
  return { connection, client, namespace: options.namespace, close: () => connection.close() };
}
