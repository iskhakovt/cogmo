import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootstrapLock } from "./bootstrap-lock.js";

// Never connected: `postgres()` opens a connection on the first query only.
const URL = "postgres://cogmo@127.0.0.1:1/cogmo";

afterEach(() => {
  vi.unstubAllEnvs();
});

function withPgmax(value: string): ReturnType<typeof postgres> {
  vi.stubEnv("PGMAX", value);
  return postgres(URL);
}

describe("bootstrapLock", () => {
  it.each([
    ["max: 1", () => postgres(URL, { max: 1 }), "max=1 opens 1;"],
    ["?max=1", () => postgres(`${URL}?max=1`), "max=1 opens 1;"],
    ["PGMAX=1", () => withPgmax("1"), "max=1 opens 1;"],
    ["?max=0.5", () => postgres(`${URL}?max=0.5`), "max=0.5 opens 1;"],
    ["?max=0", () => postgres(`${URL}?max=0`), "max=0 opens 0;"],
    ["?max=abc", () => postgres(`${URL}?max=abc`), "max=NaN opens 0;"],
    ["PGMAX=abc", () => withPgmax("abc"), "max=NaN opens 0;"],
    ["an empty ?max=", () => postgres(`${URL}?max=`), "max=0 opens 0;"],
    ["?max=false", () => postgres(`${URL}?max=false`), "max=false opens 0;"],
    ["PGMAX=disable", () => withPgmax("disable"), "max=false opens 0;"],
  ])("refuses a pool sized by %s", async (_, client, message) => {
    const sql = client();
    expect(() => bootstrapLock(sql)).toThrow(`at least 2, but ${message}`);
    await sql.end();
  });

  it("refuses a max the driver left unparsed", () => {
    const sql = { options: { max: "abc" } } as unknown as ReturnType<typeof postgres>;
    expect(() => bootstrapLock(sql)).toThrow("at least 2, but max=abc opens 0;");
  });

  it.each([
    ["max: 2", () => postgres(URL, { max: 2 })],
    ["the default pool", () => postgres(URL)],
    ["?max=5", () => postgres(`${URL}?max=5`)],
    ["PGMAX=5", () => withPgmax("5")],
    ["?max=1.5, which opens 2", () => postgres(`${URL}?max=1.5`)],
    [
      "an explicit max: undefined, which takes the default",
      () => postgres(URL, { max: undefined } as unknown as Parameters<typeof postgres>[1]),
    ],
  ])("accepts %s", async (_, client) => {
    const sql = client();
    expect(bootstrapLock(sql)).toBeTypeOf("function");
    await sql.end();
  });
});
