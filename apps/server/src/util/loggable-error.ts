/**
 * What a log line may record of a thrown value that can carry content: a
 * failed statement's message and `params` hold the row's text, a provider's
 * echoes the request, a channel library's error holds the message it was
 * sending. The message, the cause's message and every other field stay out.
 */

/** How far down the `cause` chain a code, status or constraint is looked for. */
const MAX_CAUSE_DEPTH = 4;
const MAX_FRAMES = 12;

/** A class name, an `ApplicationFailure` type or a constraint name: identifiers written in code. */
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
/** A SQLSTATE: five characters, a digit among them. */
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/;
/** A Node, undici or postgres-js code: `ECONNRESET`, `ERR_INVALID_URL`, `UND_ERR_SOCKET`, `CONNECT_TIMEOUT`. */
const SYSTEM_CODE = /^(E[A-Z0-9]{2,}|(ERR|UND_ERR|CONNECT|CONNECTION)_[A-Z0-9_]{1,56})$/;
/** V8's frame: `at name (location:line:column)` or `at location:line:column`, the location a file or a Node module. */
const FRAME =
  /^at (?:(?:async |new )*[\w$.<>#[\] ]{1,120} \()?(?:file:\/\/|node:|\/)[^\s()]+:\d+:\d+\)?$/;

export interface LoggableError {
  /** The error's class. */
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
      chain.filter((link) => "name" in link && link.name === "ApplicationFailure"),
      ["type"],
      identifier,
    );
    const code = first(chain, ["code", "error_code"], (v) => integer(v) ?? knownCode(v));
    const status = first(chain, ["status", "statusCode"], integer);
    const constraint = first(
      chain.filter((link) => "code" in link && matches(SQLSTATE, link.code)),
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
  return matches(SQLSTATE, value) || matches(SYSTEM_CODE, value) ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** The error's own `name` where it sets one, else its class: most subclasses leave `name` as `Error`. */
function nameOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return typeof error;
  const own = "name" in error ? identifier(error.name) : undefined;
  if (own !== undefined && own !== "Error") return own;
  return identifier(error.constructor?.name) ?? "Error";
}

/**
 * The stack's frames below its message. A message can span lines, and the
 * stack may quote one the error no longer has, so a line counts only as a
 * whole V8 frame with a code location, and a stack that doesn't quote the
 * current message yields none.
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
