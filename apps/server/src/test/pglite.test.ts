import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { findPgErrorByCode } from "../db/pg-errors.js";
import type { Database } from "../db/transactor.js";
import { expectDefined } from "./assertions.js";
import { createTestDatabase, truncateAll } from "./pglite.js";

let db: Database;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDatabase());
});

afterAll(async () => {
  await close();
});

const CountRowsSchema = z.object({ rows: z.array(z.object({ n: z.number() })).length(1) });
const IdRowsSchema = z.object({ rows: z.array(z.object({ id: z.string() })).length(1) });
const RoleRowsSchema = z.object({ rows: z.array(z.object({ role: z.string() })).length(1) });

async function countRows(table: "users" | "web_sessions"): Promise<number> {
  const { rows } = CountRowsSchema.parse(
    await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`),
  );
  return expectDefined(rows[0], "count row").n;
}

/** A user and a web session that references it. */
async function seedLinkedRows(): Promise<void> {
  const { rows } = IdRowsSchema.parse(
    await db.execute(sql`INSERT INTO users DEFAULT VALUES RETURNING id`),
  );
  const userId = expectDefined(rows[0], "user row").id;
  await db.execute(
    sql`INSERT INTO web_sessions (token_hash, user_id, expires_at) VALUES ('h', ${userId}, now())`,
  );
}

describe("truncateAll", () => {
  it("empties tables linked by a foreign key", async () => {
    await seedLinkedRows();
    expect(await countRows("users")).toBe(1);
    expect(await countRows("web_sessions")).toBe(1);

    await truncateAll(db);

    expect(await countRows("users")).toBe(0);
    expect(await countRows("web_sessions")).toBe(0);
  });

  it("leaves foreign keys enforced afterwards", async () => {
    await seedLinkedRows();
    await truncateAll(db);

    const orphan = await db
      .execute(
        sql`INSERT INTO web_sessions (token_hash, user_id, expires_at)
            VALUES ('h', '019ae000-0000-7000-8000-000000000000', now())`,
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(findPgErrorByCode(orphan, ["23503"])?.code).toBe("23503");

    const { rows } = RoleRowsSchema.parse(
      await db.execute(sql`SELECT current_setting('session_replication_role') AS role`),
    );
    expect(expectDefined(rows[0], "role row").role).toBe("origin");
  });

  it("empties a schema that is already empty", async () => {
    await truncateAll(db);
    await truncateAll(db);
    expect(await countRows("users")).toBe(0);
  });
});
