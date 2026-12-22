import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { captureLogLines } from "../test/log-lines.js";

const CONTENT = "PLANTED-TEXT";

/** Port 1 refuses, so a statement is logged, sent nowhere and fails as the driver fails it. */
async function unreachableDb() {
  vi.stubEnv("DATABASE_URL", "postgresql://cogmo@127.0.0.1:1/cogmo");
  vi.resetModules();
  const loggerModule = await import("../logger.js");
  // `resetModules` gives `db` a logger of its own.
  vi.spyOn(loggerModule.logger, "trace").mockImplementation(logger.trace.bind(logger));
  const { db } = await import("./index.js");
  vi.unstubAllEnvs();
  return db;
}

it("logs a statement and how many parameters it binds, none of their values", async () => {
  const traced = captureLogLines("trace");
  const db = await unreachableDb();
  const failed = captureLogLines("warn");

  const failure: unknown = await db.execute(sql`select ${CONTENT}::text, ${7}::int`).then(
    () => undefined,
    (error: unknown) => error,
  );
  logger.warn({ err: failure }, "failed");

  expect(traced()).toEqual([
    expect.objectContaining({
      msg: "drizzle query",
      query: "select $1::text, $2::int",
      paramCount: 2,
    }),
  ]);
  expect(JSON.stringify(traced())).not.toContain(CONTENT);
  // The same statement's failure, from the real driver.
  expect(failed()[0]).toMatchObject({ err: { name: "DrizzleQueryError", code: "ECONNREFUSED" } });
  expect(JSON.stringify(failed())).not.toContain(CONTENT);
  expect(JSON.stringify(failed())).not.toContain("127.0.0.1");
});
