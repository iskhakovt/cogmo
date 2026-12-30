import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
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
  type SecretsAnswer,
  type ToEgressChild,
} from "./child-protocol.js";
import type { EgressSubject } from "./credential.js";
import type { EgressAdmission } from "./policy.js";
import type { EgressCa, EgressProxy, EgressProxyEnd, EgressProxyOptions } from "./proxy.js";

/**
 * The egress proxy's process as `cogmo serve` runs it (design/skills-egress.md →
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

/** Counts the proxy's calls being answered, and refuses one more than `max`. */
export class EgressCalls {
  readonly max: number;
  #underWay = 0;

  constructor(max: number) {
    this.max = max;
  }

  /** Whether another may start; one that does is given back with `done`. */
  start(): boolean {
    if (this.#underWay >= this.max) return false;
    this.#underWay += 1;
    return true;
  }

  done(): void {
    this.#underWay -= 1;
  }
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
  secrets: EgressProxyOptions["secrets"];
  /**
   * Shared by every process this one starts: a call outlives the proxy that
   * made it while the database is stuck.
   */
  calls: EgressCalls;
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
  let overloaded = false;
  /** The message that filled the channel, until it is written. */
  let blocking: ToEgressChild | null = null;
  let malformed = false;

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
    // A process that is gone shows as its exit, and one that does not read what
    // it is sent gets no more answers until it does: its deadline refuses the
    // request.
    if (!child.connected || (blocking !== null && message.type !== "stop")) return;
    const roomLeft = child.send(message, () => {
      if (blocking === message) blocking = null;
    });
    if (!roomLeft) blocking = message;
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
      if (malformed) return;
      malformed = true;
      log.error("skills egress proxy's process sent a malformed message");
      return;
    }
    match(message.data)
      .with({ type: "listening" }, () => listening.resolve())
      .with({ type: "call" }, async ({ id, call }) => {
        if (options.calls.start()) return send(await answered(options, id, call));
        send({ type: "failed", id });
        if (overloaded) return;
        overloaded = true;
        log.error({ max: options.calls.max }, "skills egress proxy's calls pile up; failing more");
      })
      .exhaustive();
  });

  void ended.then(() => listening.reject(new Error("the egress proxy's process did not start")));
  try {
    const { ca, calls, credentialKey, gate, tunnel } = options;
    send({
      type: "start",
      socketPath,
      ca,
      credentialKey: Buffer.from(credentialKey).toString("base64"),
      gate,
      tunnel,
      callMs: timing.callMs,
      maxCalls: calls.max,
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

/** The reply to a call that `calls` let start: its answer, or that it failed, which the proxy takes as a refusal. */
async function answered(
  deps: Pick<EgressChildOptions, "admit" | "secrets" | "audit" | "calls">,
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
  } finally {
    deps.calls.done();
  }
}

function answer(
  { admit, secrets, audit }: Pick<EgressChildOptions, "admit" | "secrets" | "audit">,
  call: EgressCall,
): Promise<AdmitAnswer | SecretsAnswer | string | null> {
  return match(call)
    .returnType<Promise<AdmitAnswer | SecretsAnswer | string | null>>()
    .with({ method: "admit" }, async ({ subject }) => admit(subject))
    .with({ method: "begin" }, ({ method: _method, ...request }) => audit.begin(request))
    .with({ method: "secrets" }, async ({ subject, names }) => {
      const values = await secrets(subject, names);
      return values && [...values];
    })
    .with({ method: "complete" }, async ({ rowId, completion }) => {
      await audit.complete(rowId, completion);
      return null;
    })
    .with({ method: "refused" }, async ({ method: _method, ...request }) => {
      await audit.refused(request);
      return null;
    })
    .with({ method: "shadowed" }, async ({ method: _method, ...request }) => {
      await audit.shadowed(request);
      return null;
    })
    .exhaustive();
}

/** How often what the process printed is counted into the log. */
const WITHHELD_LOG_MS = 60_000;

/** The longest line of its logger that is read; one with every field is a fraction of it. */
const MAX_LINE_BYTES = 16 * 1024;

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
  readLines(stdout, withhold, (line) => {
    const logged = EgressChildLogSchema.safeParse(parsedJson(line.toString()));
    if (!logged.success) return withhold(line.length);
    const { level, msg, component: _component, ...fields } = logged.data;
    log[LEVELS[level]](fields, msg);
  });
  streamOf(child.stderr).on("data", (chunk: Buffer) => withhold(chunk.length));
  child.once("close", report);
}

/** Hands on each line of `stream`, holding no more than `MAX_LINE_BYTES`; a longer one only as sizes. */
function readLines(
  stream: Readable,
  overlong: (bytes: number) => void,
  read: (line: Buffer) => void,
): void {
  let held: Buffer = Buffer.alloc(0);
  let dropping = false;
  const take = (part: Buffer) => {
    if (dropping) return overlong(part.length);
    if (held.length + part.length <= MAX_LINE_BYTES) {
      held = Buffer.concat([held, part]);
      return;
    }
    overlong(held.length + part.length);
    held = Buffer.alloc(0);
    dropping = true;
  };
  const end = () => {
    if (held.length > 0) read(held);
    held = Buffer.alloc(0);
    dropping = false;
  };
  stream.on("data", (chunk: Buffer) => {
    let from = 0;
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
      take(chunk.subarray(from, at));
      end();
      from = at + 1;
    }
    take(chunk.subarray(from));
  });
  stream.once("end", end);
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
