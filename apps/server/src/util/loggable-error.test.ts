import { ApplicationFailure } from "@temporalio/common";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { loggableError } from "./loggable-error.js";

const MARKER = "Lives in Berlin";

describe("loggableError", () => {
  it("reduces a failed statement to its class, SQLSTATE, constraint and frames", () => {
    const driver = Object.assign(new Error(`duplicate key (text)=(${MARKER})`), {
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

  it("keeps a provider error's status and type", () => {
    class BadRequestError extends Error {}
    const error = Object.assign(new BadRequestError(`400 ${MARKER}`), {
      status: 400,
      type: "invalid_request_error",
      error: { message: MARKER },
    });

    expect(loggableError(error)).toMatchObject({
      name: "BadRequestError",
      type: "invalid_request_error",
      status: 400,
    });
    expect(JSON.stringify(loggableError(error))).not.toContain(MARKER);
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

  it("returns for a value whose accessors throw, and for a cause that is itself", () => {
    const hostile = Object.defineProperty({}, "code", {
      enumerable: true,
      get: () => {
        throw new Error(MARKER);
      },
    });
    expect(loggableError(hostile)).toEqual({ name: "unreadable" });

    const cyclic = new Error("x");
    cyclic.cause = cyclic;
    expect(loggableError(cyclic).name).toBe("Error");
  });
});
