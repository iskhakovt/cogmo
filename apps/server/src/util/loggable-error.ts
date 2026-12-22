/**
 * What a log line may record of a thrown value that can carry content: a
 * failed statement's message and `params` hold the row's text, a provider's
 * echoes the request, a channel library's error holds the message it was
 * sending. The message, the cause's message and every other field stay out.
 */

import { ApplicationFailure } from "@temporalio/common";

/** How far down the `cause` chain a code, status or constraint is looked for. */
const MAX_CAUSE_DEPTH = 4;
const MAX_FRAMES = 12;

/** A class name, an `ApplicationFailure` type or a constraint name: identifiers written in code. */
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
/** A SQLSTATE: five characters, a digit among them. */
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;
/** The codes Node, undici and postgres-js set on a socket, a lookup, a file call or a bad argument. */
const SYSTEM_CODES: ReadonlySet<unknown> = new Set([
  "EACCES",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "EBUSY",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EEXIST",
  "EHOSTUNREACH",
  "EINVAL",
  "EIO",
  "EISDIR",
  "EMFILE",
  "ENETDOWN",
  "ENETUNREACH",
  "ENFILE",
  "ENOENT",
  "ENOMEM",
  "ENOSPC",
  "ENOTCONN",
  "ENOTDIR",
  "ENOTEMPTY",
  "ENOTFOUND",
  "EPERM",
  "EPIPE",
  "EPROTO",
  "EROFS",
  "ETIMEDOUT",
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_ARG_VALUE",
  "ERR_INVALID_STATE",
  "ERR_INVALID_URL",
  "ERR_OUT_OF_RANGE",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_WRITE_AFTER_END",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_DESTROYED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
]);
/** The names a platform error carries where its class says less: an abort's `DOMException`, a plain `Error`. */
const PLATFORM_NAMES: ReadonlySet<unknown> = new Set(["AbortError", "TimeoutError"]);
/** V8's frame in a script: `at name (location:line:column)` or `at location:line:column`. */
const FRAME =
  /^at (?:(?:async |new )*[\w$.<>#[\] ]{1,120} \()?(?:file:\/\/)?\/[^\s()]+\.[cm]?[jt]s:\d+:\d+\)?$/;

export interface LoggableError {
  /** The error's class. An own `name` can be a response's, as an S3 error's is, so it counts only for an abort or a timeout. */
  name: string;
  /** An `ApplicationFailure`'s kind. A provider's own `type` comes from its response, so it stays out. */
  type?: string;
  /** A SQLSTATE, a Node error code, or a gRPC or Bot API number; any other code may be a response's text. */
  code?: string | number;
  /** The HTTP status. */
  status?: number;
  /** The constraint a statement broke. */
  constraint?: string;
  /** Where it was thrown: the stack's frames, without the message above them. */
  frames?: ReadonlyArray<string>;
}

/**
 * `error` as its class, type, code, status, constraint and stack frames. A
 * wrapper (Drizzle's, `fetch`'s) names none of these itself, so each is the
 * first found down the `cause` chain. Total: whatever was thrown, it returns.
 */
export function loggableError(error: unknown): LoggableError {
  try {
    const chain = causeChain(error);
    const type = first(
      chain.filter((link) => link instanceof ApplicationFailure),
      ["type"],
      identifier,
    );
    // An SDK's API error copies `code` from the response body beside its `status`.
    const own = chain.filter(
      (link) => link instanceof Error && !("status" in link || "statusCode" in link),
    );
    const code = first(own, ["code", "error_code"], (v) => integer(v) ?? knownCode(v));
    const status = first(chain, ["status", "statusCode"], integer);
    const constraint = first(
      own.filter((link) => "code" in link && matches(SQLSTATE, link.code)),
      ["constraint_name", "constraint"],
      identifier,
    );
    const frames = error instanceof Error ? framesOf(error) : [];
    return {
      name: nameOf(error),
      ...(type !== undefined && { type }),
      ...(code !== undefined && { code }),
      ...(status !== undefined && { status }),
      ...(constraint !== undefined && { constraint }),
      ...(frames.length > 0 && { frames }),
    };
  } catch {
    // A thrown value whose accessors throw.
    return { name: "unreadable" };
  }
}

function causeChain(error: unknown): ReadonlyArray<object> {
  const chain: object[] = [];
  let current = error;
  while (typeof current === "object" && current !== null && chain.length < MAX_CAUSE_DEPTH) {
    chain.push(current);
    current = "cause" in current ? current.cause : undefined;
  }
  return chain;
}

/** The first value `read` accepts under one of `keys`, the outermost error's first. */
function first<T>(
  chain: ReadonlyArray<object>,
  keys: ReadonlyArray<string>,
  read: (value: unknown) => T | undefined,
): T | undefined {
  for (const link of chain) {
    for (const key of keys) {
      const value = read(Reflect.get(link, key));
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === "string" && pattern.test(value);
}

function identifier(value: unknown): string | undefined {
  return matches(IDENTIFIER, value) ? value : undefined;
}

function knownCode(value: unknown): string | undefined {
  return matches(SQLSTATE, value) || (typeof value === "string" && SYSTEM_CODES.has(value))
    ? value
    : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function nameOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return typeof error;
  const own = "name" in error ? error.name : undefined;
  if (typeof own === "string" && PLATFORM_NAMES.has(own)) return own;
  return identifier(error.constructor?.name) ?? "Error";
}

/**
 * The stack's frames below its message. A message can span lines, and the
 * stack may quote one the error no longer has, so a line counts only as a
 * whole V8 frame in a script, and a stack that doesn't quote the current
 * message yields none.
 */
function framesOf(error: Error): ReadonlyArray<string> {
  const { stack, message } = error;
  if (typeof stack !== "string") return [];
  const at = stack.indexOf(message);
  if (at === -1) return [];
  return stack
    .slice(at + message.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => FRAME.test(line))
    .slice(0, MAX_FRAMES);
}
