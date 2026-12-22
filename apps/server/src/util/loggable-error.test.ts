import { ApplicationFailure } from "@temporalio/common";
import { APICallError, RetryError } from "ai";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { ClassifiedError, loggableError } from "./loggable-error.js";

const MARKER = "Lives in Berlin";

/** Named as postgres-js's: the class is what marks a SQLSTATE and a constraint as the server's. */
class PostgresError extends Error {}

describe("loggableError", () => {
  it("reduces a failed statement to its class, SQLSTATE, constraint and frames", () => {
    const driver = Object.assign(new PostgresError(`duplicate key (text)=(${MARKER})`), {
      code: "23505",
      detail: MARKER,
      constraint_name: "messages_key",
    });
    const reduced = loggableError(
      new DrizzleQueryError('insert into "messages" values ($1)', [MARKER], driver),
    );

    expect(reduced).toEqual({
      name: "DrizzleQueryError",
      code: "23505",
      constraint: "messages_key",
      frames: expect.arrayContaining([expect.stringContaining("loggable-error.test")]),
    });
    expect(JSON.stringify(reduced)).not.toContain(MARKER);
  });

  it("keeps a provider error's status, and neither the type nor the code its response chose", () => {
    class BadRequestError extends Error {}
    const error = Object.assign(new BadRequestError(`400 ${MARKER}`), {
      status: 400,
      type: "Berlin",
      code: "personal-marker-7f3a",
      constraint: "Berlin",
      error: { message: MARKER },
    });

    const { frames: _frames, ...reduced } = loggableError(error);
    expect(reduced).toEqual({ name: "BadRequestError", status: 400 });
  });

  it("keeps an ApplicationFailure's type and a channel library's numeric code", () => {
    expect(
      loggableError(ApplicationFailure.create({ type: "config", message: MARKER })),
    ).toMatchObject({ name: "ApplicationFailure", type: "config" });
    expect(
      loggableError(Object.assign(new Error(MARKER), { error_code: 429, payload: MARKER })),
    ).toMatchObject({ name: "Error", code: 429 });
  });

  it("reads a network error's code from the cause", () => {
    const cause = Object.assign(new Error(MARKER), { code: "ECONNREFUSED" });

    expect(loggableError(new TypeError("fetch failed", { cause }))).toMatchObject({
      name: "TypeError",
      code: "ECONNREFUSED",
    });
  });

  it("drops a message line that looks like a frame", () => {
    const reduced = loggableError(new Error(`first\n    at ${MARKER}`));

    expect(reduced.frames?.length).toBeGreaterThan(0);
    expect(JSON.stringify(reduced)).not.toContain(MARKER);
  });

  it("yields no frames when the stack quotes a message the error no longer has", () => {
    const error = new Error(`first\n    at ${MARKER}`);
    // V8 formats the stack on its first read.
    expect(error.stack).toContain(MARKER);
    error.message = "replaced";

    expect(loggableError(error)).toEqual({ name: "Error" });
  });

  it.each(["first", ""])(
    "drops a stale message's frame-like line when the message is now %j",
    (message) => {
      const error = new Error(
        `first\n    at ${MARKER}\n    at /private/Berlin:12:34\n    at node:private/Berlin:12:34`,
      );
      expect(error.stack).toContain(MARKER);
      error.message = message;

      expect(JSON.stringify(loggableError(error))).not.toContain("Berlin");
    },
  );

  it.each([
    ["an errno-shaped word", { code: "ELIZABETH" }],
    ["a number no known code has", { code: 123456789 }],
    [
      "a SQLSTATE and a constraint off a database error",
      { code: "AB123", constraint_name: "Berlin" },
    ],
    ["a status outside HTTP's", { status: 123456789 }],
    ["a class a response chose", { constructor: { name: "Berlin" } }],
    ["a code outside the known ones", { code: "ERR_BERLIN" }],
    ["a code on a cause that is no error", { cause: { code: "ECONNRESET" } }],
    ["a name a response chose", { name: "BerlinError" }],
    [
      "a type on an error that only names itself a failure",
      { name: "ApplicationFailure", type: "Berlin" },
    ],
  ])("drops %s", (_label, fields) => {
    const {
      frames: _frames,
      status: _status,
      ...reduced
    } = loggableError(Object.assign(new Error("x"), fields));

    expect(reduced).toEqual({ name: "Error" });
  });

  it("yields no frames when a response's name put lines in the stack's header", () => {
    const error = new Error("Bad");
    error.name = "Bad\n    at /private/Berlin.js:1:2\nend";
    error.stack = `${error.name}: Bad\n    at real (/srv/app.js:1:2)`;

    expect(loggableError(error)).toEqual({ name: "Error" });
  });

  it("yields no frames when a response's name opens with a header of its own", () => {
    // As the S3 SDK makes one: the response's code is the name V8 writes into the stack.
    class ResponseError extends Error {}
    Object.defineProperty(ResponseError.prototype, "name", {
      value: "Error: Bad\n    at /private/Berlin.js:1:2\nend",
    });
    const error = new ResponseError("Bad");
    expect(error.stack).toMatch(/^Error: Bad\n/);

    expect(loggableError(error)).toEqual({ name: "ResponseError" });
  });

  it("keeps the frames of Node's own errors, whose header names their code", () => {
    // The header plain Node writes; Vitest's stack mapping rewrites a thrown one's.
    const error = Object.assign(new TypeError("Bad"), { code: "ERR_INVALID_ARG_TYPE" });
    error.stack = "TypeError [ERR_INVALID_ARG_TYPE]: Bad\n    at send (/srv/app.js:1:2)";

    expect(loggableError(error)).toEqual({
      name: "TypeError",
      code: "ERR_INVALID_ARG_TYPE",
      frames: ["at send (/srv/app.js:1:2)"],
    });
  });

  it("keeps the frames of a platform error, and of one that renames itself once made", () => {
    class NamedError extends Error {
      override name = "NamedError";
    }

    for (const error of [new DOMException(MARKER, "AbortError"), new NamedError(MARKER)])
      expect(loggableError(error).frames?.[0]).toContain("loggable-error.test");
  });

  it("keeps a classified error's kind and status", () => {
    expect(
      loggableError(new ClassifiedError("provider call failed", "provider_unavailable", 429)),
    ).toMatchObject({ name: "ClassifiedError", type: "provider_unavailable", status: 429 });
  });

  it.each(["AbortError", "TimeoutError"])("names a platform's %s", (name) => {
    expect(loggableError(new DOMException(MARKER, name)).name).toBe(name);
  });

  it.each(["23505", "40P01"])("keeps a database error's SQLSTATE %s", (code) => {
    expect(loggableError(Object.assign(new PostgresError("x"), { code }))).toMatchObject({ code });
  });

  it.each(["ECONNRESET", "ERR_INVALID_URL", "UND_ERR_SOCKET", "CONNECT_TIMEOUT", 14])(
    "keeps the code %s",
    (code) => {
      expect(loggableError(Object.assign(new Error("x"), { code }))).toMatchObject({ code });
    },
  );

  it("ignores a name, type or code that is prose", () => {
    const error = Object.assign(new Error("x"), { name: MARKER, type: MARKER, code: MARKER });

    expect(JSON.stringify(loggableError(error))).not.toContain(MARKER);
    expect(loggableError(error).name).toBe("Error");
  });

  it.each([
    [MARKER, { name: "string" }],
    [undefined, { name: "undefined" }],
    [null, { name: "object" }],
    [Object.create(null), { name: "Error" }],
  ])("returns the kind of a thrown non-error", (thrown, expected) => {
    expect(loggableError(thrown)).toEqual(expected);
  });

  it("reads the status and network code of the last error an AI SDK RetryError holds", () => {
    const refused = new APICallError({
      message: MARKER,
      url: "https://provider.test/images",
      requestBodyValues: { prompt: MARKER },
      statusCode: 503,
      cause: Object.assign(new Error(MARKER), { code: "ECONNRESET" }),
    });
    const reduced = loggableError(
      new RetryError({
        message: MARKER,
        reason: "maxRetriesExceeded",
        errors: [new Error("first"), refused],
      }),
    );

    expect(reduced).toMatchObject({ name: "RetryError", status: 503, code: "ECONNRESET" });
    expect(JSON.stringify(reduced)).not.toContain(MARKER);
  });

  it("returns for a value whose accessors throw, and for a cause that is itself", () => {
    const hostile = Object.defineProperty(new Error("x"), "code", {
      enumerable: true,
      get: () => {
        throw new Error(MARKER);
      },
    });
    expect(loggableError(hostile)).toEqual({ name: "unreadable" });

    const cyclic = new Error("x");
    cyclic.cause = cyclic;
    expect(loggableError(cyclic).name).toBe("Error");

    const retried = Object.assign(new Error("x"), { lastError: cyclic });
    cyclic.cause = retried;
    expect(loggableError(retried).name).toBe("Error");
  });
});
