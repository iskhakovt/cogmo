import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Transactor } from "../db/index.js";
import { isStoreFailure, storeTx } from "./store-failure.js";

function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe("isStoreFailure", () => {
  it.each([
    ["a statement Drizzle sent", new DrizzleQueryError("select 1", [], new Error("boom")), true],
    ["a SQLSTATE", coded("57P01"), true],
    ["a lettered-class SQLSTATE", coded("XX000"), true],
    ["postgres-js's connect timeout", coded("CONNECT_TIMEOUT"), true],
    ["a postgres-js CONNECTION_ code", coded("CONNECTION_CLOSED"), true],
    ["a socket failure", coded("ECONNRESET"), true],
    ["a SQLSTATE down the cause chain", new Error("commit", { cause: coded("40001") }), true],
    [
      "a SQLSTATE past the depth searched",
      new Error("1", {
        cause: new Error("2", {
          cause: new Error("3", { cause: new Error("4", { cause: coded("40001") }) }),
        }),
      }),
      false,
    ],
    ["an errno code that is not a connection failure", coded("EPERM"), false],
    ["a Node ERR_ code", coded("ERR_INVALID_ARG_TYPE"), false],
    ["an error with no code", new TypeError("not a function"), false],
    ["a non-object", "57P01", false],
    ["null", null, false],
  ])("%s → %s", (_label, cause, expected) => {
    expect(isStoreFailure(cause)).toBe(expected);
  });
});

describe("storeTx", () => {
  const failed = (cause: unknown) => ({ kind: "failed" as const, cause });

  it("returns the transaction's value", async () => {
    const FAKE_TX = { __mockTx: true } as never;
    const runInTx: Transactor = (cb) => cb(FAKE_TX);

    const result = await storeTx(runInTx, async () => 7, failed);

    expect(result._unsafeUnwrap()).toBe(7);
  });

  it("maps a store failure to the caller's value", async () => {
    const cause = coded("ECONNRESET");
    const runInTx: Transactor = () => Promise.reject(cause);

    const result = await storeTx(runInTx, async () => 7, failed);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "failed", cause });
  });

  it("rethrows a throw that is not the store's, as a bug", async () => {
    const bug = new TypeError("not a function");
    const runInTx: Transactor = () => Promise.reject(bug);

    await expect(storeTx(runInTx, async () => 7, failed)).rejects.toBe(bug);
  });
});
