/**
 * What a log line may record of a thrown value that can carry content: a
 * failed statement's message and `params` hold the row's text, a provider's
 * echoes the request, a channel library's error holds the message it was
 * sending. The message, the cause's message and every other field stay out.
 *
 * An SDK can copy any field of a response onto the error it throws, so a field
 * counts for who set it, not for how its value looks: a class for its
 * prototype, a constraint for its `PostgresError`, a code for being one of a
 * closed set.
 */

import { ApplicationFailure } from "@temporalio/common";
import { describeError } from "./describe-error.js";

/** How far down the chain of causes a code, status or constraint is looked for. */
const MAX_CAUSE_DEPTH = 4;
export const MAX_FRAMES = 12;

/** A class name, a failure's type or a constraint name: identifiers written in code. */
export const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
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
const DATABASE_ERRORS: ReadonlySet<string> = new Set(["DrizzleQueryError", "PostgresError"]);
/** What postgres-js sets on every error it rejects a statement with. */
const STATEMENT_FIELDS = ["query", "parameters", "args", "types"] as const;
/** How many values `isDatabaseError` reads before it gives up. */
const MAX_SEARCHED_VALUES = 10_000;
/** V8's frame in a script: `at name (location:line:column)` or `at location:line:column`. */
export const FRAME =
  /^at (?:(?:async |new )*[\w$.<>#[\] ]{1,120} \()?(?:file:\/\/)?\/[^\s()]+\.[cm]?[jt]s:\d+:\d+\)?$/;

/**
 * An error that replaces another by a classification: a kind and an HTTP
 * status this codebase read off the original, with none of its text.
 */
export class ClassifiedError extends Error {
  readonly type: string;
  readonly httpStatus: number | null;

  constructor(message: string, type: string, httpStatus: number | null) {
    super(message);
    this.type = type;
    this.httpStatus = httpStatus;
  }
}

export interface LoggableError {
  /** The error's class, or `AbortError` or `TimeoutError` where a platform error names itself so. */
  name: string;
  /** An `ApplicationFailure`'s or a `ClassifiedError`'s kind. A provider's own `type` comes from its response. */
  type?: string;
  /** A `PostgresError`'s SQLSTATE, a known Node code, a gRPC code, or the Bot API's `error_code`. */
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
 * wrapper (Drizzle's, `fetch`'s, the AI SDK's `RetryError`) names none of these
 * itself, so each is the first found down the chain of causes. Total: whatever
 * was thrown, it returns.
 */
export function loggableError(error: unknown): LoggableError {
  try {
    const chain = causeChain(error);
    const type = first(
      chain.filter((link) => link instanceof ApplicationFailure || link instanceof ClassifiedError),
      ["type"],
      identifier,
    );
    const errors = chain.filter((link) => link instanceof Error);
    const statements = errors.filter((link) => classOf(link) === "PostgresError");
    const code =
      first(statements, ["code"], sqlstate) ??
      first(errors, ["code"], knownCode) ??
      first(errors, ["error_code"], httpStatus);
    const status = first(chain, ["status", "statusCode", "httpStatus"], httpStatus);
    const constraint = first(statements, ["constraint_name"], identifier);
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

/**
 * `error`, then what each link wraps, the outermost first: its `cause`, or the
 * `lastError` an AI SDK `RetryError` keeps in place of one. Throws what a
 * link's accessor throws.
 */
export function causeChain(error: unknown): ReadonlyArray<object> {
  const chain: object[] = [];
  let current = error;
  while (typeof current === "object" && current !== null && chain.length < MAX_CAUSE_DEPTH) {
    chain.push(current);
    current = wrappedBy(current);
  }
  return chain;
}

/**
 * `error`'s text, but a database error's class and SQLSTATE or network code:
 * for a failure passed on as text that a log line carries.
 */
export function loggableErrorText(error: unknown): string {
  if (!isDatabaseError(error)) return describeError(error);
  const { name, code } = loggableError(error);
  return code === undefined ? name : `${name} (${code})`;
}

/**
 * Whether `error`, or anything it holds, came from the database: Drizzle's
 * wrapper, the server's own error, or any error postgres-js rejected a
 * statement with, a lost connection's included. Searches what a logger would
 * write: every cause, an `errors` list, and every field, through plain objects
 * and arrays. Total: an error it can't read, or can't finish searching within
 * `MAX_SEARCHED_VALUES`, counts as one.
 */
export function isDatabaseError(error: unknown): boolean {
  try {
    return holdsDatabaseError(error);
  } catch {
    return true;
  }
}

function holdsDatabaseError(error: unknown): boolean {
  const seen = new Set<object>();
  const pending: unknown[] = [error];
  let searched = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    if (DATABASE_ERRORS.has(classOf(current)) || STATEMENT_FIELDS.every((f) => f in current)) {
      return true;
    }
    seen.add(current);
    // pino calls a `cause` that is a function, and writes what it returns.
    if (typeof Reflect.get(current, "cause") === "function") return true;
    for (const value of valuesIn(current)) {
      searched += 1;
      if (searched > MAX_SEARCHED_VALUES) return true;
      pending.push(value);
    }
  }
  return false;
}

/** What `holder` holds, read one at a time: a list can be of any length. */
function* valuesIn(holder: object): Generator<unknown> {
  if (ArrayBuffer.isView(holder)) return;
  if (Array.isArray(holder)) {
    yield* holder;
    return;
  }
  // Not enumerable on the errors the runtime makes.
  yield Reflect.get(holder, "cause");
  yield Reflect.get(holder, "errors");
  for (const key in holder) yield Reflect.get(holder, key);
}

function wrappedBy(link: object): unknown {
  const cause: unknown = Reflect.get(link, "cause");
  if (cause !== undefined && cause !== null) return cause;
  const last: unknown = Reflect.get(link, "lastError");
  return last instanceof Error ? last : undefined;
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

function sqlstate(value: unknown): string | undefined {
  return matches(SQLSTATE, value) ? value : undefined;
}

/** A code of `SYSTEM_CODES`, or one of gRPC's (0 to 16). */
function knownCode(value: unknown): string | number | undefined {
  if (typeof value === "string") return SYSTEM_CODES.has(value) ? value : undefined;
  return integerIn(value, 0, 16);
}

/** Whether `code` is one a `LoggableError` can carry. */
export function isLoggableCode(code: string | number): boolean {
  return (sqlstate(code) ?? knownCode(code) ?? httpStatus(code)) !== undefined;
}

function httpStatus(value: unknown): number | undefined {
  return integerIn(value, 100, 599);
}

function integerIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function nameOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return typeof error;
  const own = "name" in error ? error.name : undefined;
  return typeof own === "string" && PLATFORM_NAMES.has(own) ? own : classOf(error);
}

/** The name of `error`'s class, read off its prototype: an own `constructor` field is a response's. */
export function classOf(error: object): string {
  const prototype: unknown = Object.getPrototypeOf(error);
  if (typeof prototype !== "object" || prototype === null) return "Error";
  const made: unknown = Reflect.get(prototype, "constructor", error);
  return (typeof made === "function" && identifier(made.name)) || "Error";
}

/**
 * The stack's frames below its header. V8 writes the header, `<name>: <message>`,
 * when the error is made, and both can hold a response's lines, a frame's shape
 * among them. So an error whose name is no identifier, or whose stack doesn't
 * open with its own header, yields no frames.
 */
function framesOf(error: Error): ReadonlyArray<string> {
  const { stack, message } = error;
  if (typeof stack !== "string" || identifier(error.name) === undefined) return [];
  const prototype: unknown = Object.getPrototypeOf(error);
  const inherited =
    typeof prototype === "object" && prototype !== null
      ? Reflect.get(prototype, "name", error)
      : undefined;
  const code = "code" in error ? knownCode(error.code) : undefined;
  const header = [error.name, inherited, classOf(error), "Error"]
    .flatMap((name) => identifier(name) ?? [])
    // Node's own errors name their code: `TypeError [ERR_INVALID_ARG_TYPE]: <message>`.
    .flatMap((name) => (code === undefined ? [name] : [name, `${name} [${code}]`]))
    .map((name) => (message === "" ? name : `${name}: ${message}`))
    .find((candidate) => stack.startsWith(`${candidate}\n`));
  if (header === undefined) return [];
  return stack
    .slice(header.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => FRAME.test(line))
    .slice(0, MAX_FRAMES);
}
