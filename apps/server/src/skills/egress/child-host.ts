import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { abortable } from "../../util/abortable.js";
import { finishesWithin } from "../../util/finishes-within.js";
import { loggableError } from "../../util/loggable-error.js";
import { bundleFromSource } from "../source-bundle.js";
import { timeoutSignal } from "../wall-clock.js";
import type { EgressAudit } from "./audit.js";
import {
  type AdmitAnswer,
  type EgressCall,
  EgressChildLogSchema,
  type EgressStart,
  FromEgressChildSchema,
  type ToEgressChild,
} from "./child-protocol.js";
import type { EgressSubject } from "./credential.js";
import type { EgressAdmission } from "./policy.js";
import type { EgressCa, EgressProxy, EgressProxyEnd } from "./proxy.js";

/**
 * The egress proxy's process as `cogmo serve` runs it (design/skills.md →
 * Egress proxy → The process): forked under the permission model with an
 * environment of its own, sent what it works with over IPC, answered its
 * admission and audit calls, and known to be gone before anything follows it.
 */

const log = logger.child({ component: "skills.egress" });

export interface EgressChildTiming {
  /** From the fork until it listens. */
  startMs: number;
  /** How long the proxy waits for `cogmo serve` to answer a call before it refuses the request. */
  callMs: number;
  /** Between asking it to stop and `SIGKILL`. */
  stopMs: number;
}

export interface EgressChildOptions {
  /** The Unix socket it listens on. */
  socketPath: string;
  ca: EgressCa;
  credentialKey: Uint8Array;
  gate: EgressStart["gate"];
  tunnel: EgressStart["tunnel"];
  audit: EgressAudit;
  admit(subject: EgressSubject): Promise<EgressAdmission>;
  timing: EgressChildTiming;
  /** Gives up on a start under way. */
  signal: AbortSignal;
}

/** Starts the proxy in a process of its own; one that does not start is gone when this rejects. */
export async function startEgressChild(options: EgressChildOptions): Promise<EgressProxy> {
  const entry = await egressChildEntry();
  options.signal.throwIfAborted();
  return runOnEgressChild(await forkEgressChild(entry, options.socketPath), options);
}

/**
 * Forks `entry`, a bundle of `child-bundle.ts`'s. Its launch names no option of
 * this process's, so tracing's preload stays out of it, and its environment
 * holds the logger's two settings alone.
 *
 * @public Exported for `child-host.test.ts`, which crashes and stops the process.
 */
export async function forkEgressChild(entry: string, socketPath: string): Promise<ChildProcess> {
  // As written, which is how the permission model compares them.
  const socketDir = resolve(dirname(socketPath));
  const child = fork(entry, [], {
    execArgv: [
      "--permission",
      `--allow-fs-read=${entry}`,
      `--allow-fs-read=${socketDir}`,
      `--allow-fs-write=${socketDir}`,
      "--allow-net",
      "--disallow-code-generation-from-strings",
      // `--allow-net`'s own, and mockttp's use of `url.parse`.
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=DEP0169",
    ],
    env: { NODE_ENV: "production", LOG_LEVEL: logger.level },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    serialization: "json",
  });
  if (child.pid === undefined) {
    const [e] = await once(child, "error");
    throw e;
  }
  return child;
}

/**
 * Has a forked process run the proxy.
 *
 * @public Exported for `child-host.test.ts`, which hands it a process it forked.
 */
export async function runOnEgressChild(
  child: ChildProcess,
  options: EgressChildOptions,
): Promise<EgressProxy> {
  const { timing, signal, socketPath } = options;
  const listening = Promise.withResolvers<void>();
  let stopping = false;

  const ended = new Promise<EgressProxyEnd>((done) => {
    child.once("exit", (code, killedBy) =>
      done(stopping ? { kind: "closed" } : { kind: "exited", code, signal: killedBy }),
    );
  });
  const kill = async () => {
    stopping = true;
    child.kill("SIGKILL");
    await ended;
  };
  const send = (message: ToEgressChild) => {
    // A process that is gone shows as its exit.
    if (child.connected) child.send(message, () => undefined);
  };

  child.on("error", (e) => {
    log.warn({ err: loggableError(e) }, "skills egress proxy's process could not be reached");
  });
  // It exits when its channel closes; without one it can admit nothing.
  child.once("disconnect", () => {
    if (!stopping) child.kill("SIGKILL");
  });
  relayOutput(child);
  child.on("message", (raw) => {
    const message = FromEgressChildSchema.safeParse(raw);
    if (!message.success) {
      // Its deadline refuses the request.
      log.error("skills egress proxy's process sent a malformed message");
      return;
    }
    match(message.data)
      .with({ type: "listening" }, () => listening.resolve())
      .with({ type: "call" }, async ({ id, call }) => send(await answered(options, id, call)))
      .exhaustive();
  });

  void ended.then(() => listening.reject(new Error("the egress proxy's process did not start")));
  try {
    const { ca, credentialKey, gate, tunnel } = options;
    send({
      type: "start",
      socketPath,
      ca,
      credentialKey: Buffer.from(credentialKey).toString("base64"),
      gate,
      tunnel,
      callMs: timing.callMs,
    });
    await abortable(listening.promise, AbortSignal.any([signal, timeoutSignal(timing.startMs)]));
  } catch (e) {
    const { exitCode: code, signalCode } = child;
    if (code !== null || signalCode !== null) {
      log.error({ code, signal: signalCode }, "skills egress proxy ended before it listened");
    }
    await kill();
    throw e;
  }
  return {
    socketPath,
    ended,
    close: async () => {
      stopping = true;
      send({ type: "stop" });
      if (await finishesWithin(ended, timing.stopMs)) return;
      log.warn("skills egress proxy did not stop when asked; killing its process");
      await kill();
    },
  };
}

/** The reply to a call: its answer, or that it failed, which the proxy takes as a refusal. */
async function answered(
  deps: Pick<EgressChildOptions, "admit" | "audit">,
  id: number,
  call: EgressCall,
): Promise<ToEgressChild> {
  try {
    return { type: "answer", id, value: await answer(deps, call) };
  } catch (e) {
    log.error(
      { err: loggableError(e), call: call.method },
      "a call from the skills egress proxy failed",
    );
    return { type: "failed", id };
  }
}

function answer(
  { admit, audit }: Pick<EgressChildOptions, "admit" | "audit">,
  call: EgressCall,
): Promise<AdmitAnswer | string | null> {
  return match(call)
    .returnType<Promise<AdmitAnswer | string | null>>()
    .with({ method: "admit" }, async ({ subject }) => admit(subject))
    .with({ method: "begin" }, ({ subject, target, requestBytes }) =>
      audit.begin({ subject, target, requestBytes }),
    )
    .with({ method: "complete" }, async ({ rowId, completion }) => {
      await audit.complete(rowId, completion);
      return null;
    })
    .with({ method: "refused" }, async ({ subject, target, reason }) => {
      await audit.refused({ subject, target, reason });
      return null;
    })
    .with({ method: "shadowed" }, async ({ subject, target }) => {
      await audit.shadowed({ subject, target });
      return null;
    })
    .exhaustive();
}

/** How often what the process printed is counted into the log. */
const WITHHELD_LOG_MS = 60_000;

/**
 * Logs the lines of the process's own logger, which writes stdout, field by
 * known field. Anything else it prints is mockttp's or Node's, may quote a
 * request, and is logged as a byte count alone.
 */
function relayOutput(child: ChildProcess): void {
  let bytes = 0;
  let timer: NodeJS.Timeout | undefined;
  const report = () => {
    clearTimeout(timer);
    timer = undefined;
    if (bytes > 0) log.warn({ bytes }, "skills egress proxy printed text, which is withheld");
    bytes = 0;
  };
  const withhold = (size: number) => {
    bytes += size;
    timer ??= setTimeout(report, WITHHELD_LOG_MS).unref();
  };
  const stdout = streamOf(child.stdout);
  createInterface({ input: stdout }).on("line", (line) => {
    const logged = EgressChildLogSchema.safeParse(parsedJson(line));
    if (!logged.success) return withhold(Buffer.byteLength(line));
    const { level, msg, component: _component, ...fields } = logged.data;
    log[LEVELS[level]](fields, msg);
  });
  streamOf(child.stderr).on("data", (chunk: Buffer) => withhold(chunk.length));
  child.once("close", report);
}

/** pino's numbers for its levels. */
const LEVELS = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
} as const;

function streamOf(output: Readable | null): Readable {
  if (output === null) throw new Error("the egress proxy's process has no output to read");
  return output;
}

function parsedJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

let sourceBundle: Promise<string> | undefined;

/** The process's entry: beside the bundled host, or bundled from source on first use. */
function egressChildEntry(): Promise<string> {
  if (!import.meta.url.endsWith(".ts")) {
    return Promise.resolve(fileURLToPath(new URL("./egress-child.cjs", import.meta.url)));
  }
  sourceBundle ??= bundleEgressChild(fileURLToPath(new URL("./child-entry.ts", import.meta.url)));
  // A failed build is not kept, so the next start builds again.
  sourceBundle.catch(() => {
    sourceBundle = undefined;
  });
  return sourceBundle;
}

/**
 * The bundle of `entry`, built from source.
 *
 * @public Exported for `child-host.test.ts`, whose entry trusts the test's own upstream.
 */
export async function bundleEgressChild(entry: string): Promise<string> {
  const { buildEgressChild, EGRESS_CHILD_FILE } = await import("./child-bundle.js");
  const dir = await bundleFromSource("cogmo-egress-child", (outDir) =>
    buildEgressChild({ entry, outDir }),
  );
  return join(dir, EGRESS_CHILD_FILE);
}
