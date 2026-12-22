import { Console } from "node:console";
import { setImmediate as nextTurn } from "node:timers/promises";
import { match } from "ts-pattern";
import type { z } from "zod";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { EgressAudit } from "./audit.js";
import {
  AdmitAnswerSchema,
  BeginAnswerSchema,
  DoneAnswerSchema,
  type EgressCall,
  type EgressStart,
  type FromEgressChild,
  ToEgressChildSchema,
} from "./child-protocol.js";
import type { EgressSubject } from "./credential.js";
import type { EgressAdmission } from "./policy.js";
import type { EgressProxy, EgressProxyOptions } from "./proxy.js";

/**
 * The egress proxy's process (design/skills.md → Egress proxy → The process):
 * the proxy, with admission and the audit asked of `cogmo serve` over IPC. It
 * ends when that channel closes, so it never outlives the `serve` that forked
 * it.
 */

const log = logger.child({ component: "skills.egress" });

const EXIT_START_FAILED = 1;
/** The IPC channel closed. */
const EXIT_SERVE_GONE = 3;

/** A call not answered yet. */
interface PendingCall {
  answer(value: unknown): void;
  fail(error: Error): void;
  settled: Promise<unknown>;
}

/** Runs this process as the proxy `start` starts. */
export function runEgressChild(start: (options: EgressProxyOptions) => Promise<EgressProxy>): void {
  // stdout carries the logger's lines alone; mockttp prints requests' own text.
  globalThis.console = new Console(process.stderr);
  process.on("uncaughtExceptionMonitor", (e) => {
    log.error({ err: loggableError(e) }, "skills egress proxy crashed");
  });
  process.on("disconnect", () => process.exit(EXIT_SERVE_GONE));
  // A signal to the whole process group is `cogmo serve`'s to act on: it stops
  // this process once the skills that send through it have stopped.
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => undefined);

  const calls = createCalls();
  let starting: Promise<EgressProxy> | null = null;

  process.on("message", (raw) => {
    const message = ToEgressChildSchema.safeParse(raw);
    if (!message.success) {
      log.error("skills egress proxy got a malformed message");
      return;
    }
    match(message.data)
      .with({ type: "start" }, (options) => {
        starting = start(proxyOptions(options, calls.ask));
        starting.then(
          () => send({ type: "listening" }, () => undefined),
          (e: unknown) => {
            log.error({ err: loggableError(e) }, "skills egress proxy did not start");
            process.exit(EXIT_START_FAILED);
          },
        );
      })
      .with({ type: "stop" }, async () => {
        await (await starting)?.close();
        // The rows of the requests it cut.
        await calls.idle();
        process.exit(0);
      })
      .with({ type: "answer" }, ({ id, value }) => calls.get(id)?.answer(value))
      .with({ type: "failed" }, ({ id }) =>
        calls.get(id)?.fail(new Error("cogmo serve could not answer")),
      )
      .exhaustive();
  });
}

type Ask = <T>(call: EgressCall, answer: z.ZodType<T>, callMs: number) => Promise<T>;

/** The calls in flight. One that is unanswered, failed or answered with something else rejects. */
function createCalls() {
  const pending = new Map<number, PendingCall>();
  let last = 0;
  const ask: Ask = async (call, answer, callMs) => {
    last += 1;
    const id = last;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    pending.set(id, { answer: resolve, fail: reject, settled: promise });
    const deadline = setTimeout(
      () => reject(new DOMException("cogmo serve did not answer", "TimeoutError")),
      callMs,
    );
    try {
      send({ type: "call", id, call }, reject);
      return answer.parse(await promise);
    } finally {
      clearTimeout(deadline);
      pending.delete(id);
    }
  };
  return {
    ask,
    get: (id: number) => pending.get(id),
    /** Resolves once no call is pending, those that an answer leads to included. */
    idle: async () => {
      while (pending.size > 0) {
        await Promise.allSettled([...pending.values()].map(({ settled }) => settled));
        await nextTurn();
      }
    },
  };
}

function send(message: FromEgressChild, failed: (error: Error) => void): void {
  if (process.send === undefined) throw new Error("the egress proxy's process has no IPC channel");
  process.send(message, undefined, undefined, (e: Error | null) => {
    if (e !== null) failed(e);
  });
}

function proxyOptions(
  { type: _type, callMs, credentialKey, ...options }: EgressStart,
  ask: Ask,
): EgressProxyOptions {
  const done = async (call: EgressCall) => {
    await ask(call, DoneAnswerSchema, callMs);
  };
  const audit: EgressAudit = {
    begin: (args) => ask({ method: "begin", ...args }, BeginAnswerSchema, callMs),
    complete: (rowId, completion) => done({ method: "complete", rowId, completion }),
    refused: (args) => done({ method: "refused", ...args }),
    shadowed: (args) => done({ method: "shadowed", ...args }),
  };
  const admit = async (subject: EgressSubject): Promise<EgressAdmission> =>
    match(await ask({ method: "admit", subject }, AdmitAnswerSchema, callMs))
      .returnType<EgressAdmission>()
      .with({ kind: "missing" }, ({ kind }) => ({ kind }))
      .with({ kind: "revoked" }, ({ kind }) => ({ kind, subject }))
      .with({ kind: "admitted" }, (admitted) => ({ ...admitted, subject }))
      .exhaustive();
  return { ...options, credentialKey: Buffer.from(credentialKey, "base64"), audit, admit };
}
