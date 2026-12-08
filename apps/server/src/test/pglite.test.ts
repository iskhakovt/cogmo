import { sql } from "drizzle-orm";
import { integer, pgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { coreMemoryBlocks, users } from "../agent/store/schema.js";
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

/**
 * A parent and a child under a foreign key with no cascade, created in that
 * order so a scan of `pg_tables` reaches the parent first.
 */
const fkParent = pgTable("fk_parent", { id: integer("id").primaryKey() });
const fkChild = pgTable("fk_child", { parentId: integer("parent_id").notNull() });

/** A user and a core-memory block under it. The block's `user_id` key has no cascade. */
async function seedLinkedRows(target: Database): Promise<void> {
  const [user] = await target.insert(users).values({}).returning({ id: users.id });
  await target
    .insert(coreMemoryBlocks)
    .values({ userId: expectDefined(user, "user").id, key: "identity", content: "x" });
}

describe("createTestDatabase", () => {
  it("gives each call its own database with the full schema", async () => {
    const other = await createTestDatabase();
    try {
      await seedLinkedRows(other.db);
      expect(await other.db.$count(coreMemoryBlocks)).toBe(1);
      expect(await db.$count(coreMemoryBlocks)).toBe(0);
    } finally {
      await other.close();
    }
  });
});

describe("truncateAll", () => {
  it("empties a parent ahead of its child under a foreign key that doesn't cascade", async () => {
    await db.execute(sql`CREATE TABLE fk_parent (id int PRIMARY KEY)`);
    await db.execute(sql`CREATE TABLE fk_child (parent_id int NOT NULL REFERENCES fk_parent (id))`);
    await db.insert(fkParent).values({ id: 1 });
    await db.insert(fkChild).values({ parentId: 1 });
    await seedLinkedRows(db);

    await truncateAll(db);

    expect(await db.$count(fkParent)).toBe(0);
    expect(await db.$count(fkChild)).toBe(0);
    expect(await db.$count(users)).toBe(0);
    expect(await db.$count(coreMemoryBlocks)).toBe(0);
  });

  it("leaves foreign keys enforced afterwards", async () => {
    await seedLinkedRows(db);
    await truncateAll(db);

    const orphan = await db
      .insert(coreMemoryBlocks)
      .values({ userId: "019ae000-0000-7000-8000-000000000000", key: "identity", content: "x" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(findPgErrorByCode(orphan, ["23503"])?.code).toBe("23503");

    const { rows } = z
      .object({ rows: z.array(z.object({ role: z.string() })).length(1) })
      .parse(await db.execute(sql`SELECT current_setting('session_replication_role') AS role`));
    expect(expectDefined(rows[0], "role row").role).toBe("origin");
  });
});
