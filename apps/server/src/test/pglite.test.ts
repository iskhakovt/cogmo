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
 * Two tables whose rows reference each other under foreign keys with no
 * cascade, so neither can be emptied first while the keys are checked.
 */
const fkA = pgTable("fk_a", { id: integer("id").primaryKey(), bId: integer("b_id") });
const fkB = pgTable("fk_b", { id: integer("id").primaryKey(), aId: integer("a_id").notNull() });

/** A user and a core-memory block under it. The block's `user_id` foreign key has no cascade. */
async function seedLinkedRows(target: Database): Promise<void> {
  const [user] = await target.insert(users).values({}).returning({ id: users.id });
  await target
    .insert(coreMemoryBlocks)
    .values({ userId: expectDefined(user, "user").id, key: "identity", content: "x" });
}

/** The `session_replication_role` in force where `target` runs; `origin` while foreign keys are checked. */
async function replicationRole(target: Database): Promise<string> {
  const { rows } = z
    .object({ rows: z.array(z.object({ role: z.string() })).length(1) })
    .parse(await target.execute(sql`SELECT current_setting('session_replication_role') AS role`));
  return expectDefined(rows[0], "role row").role;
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
  it("empties tables whose rows reference each other", async () => {
    await db.execute(sql`CREATE TABLE fk_a (id int PRIMARY KEY, b_id int)`);
    await db.execute(
      sql`CREATE TABLE fk_b (id int PRIMARY KEY, a_id int NOT NULL REFERENCES fk_a (id))`,
    );
    await db.execute(sql`ALTER TABLE fk_a ADD FOREIGN KEY (b_id) REFERENCES fk_b (id)`);
    await db.insert(fkA).values({ id: 1 });
    await db.insert(fkB).values({ id: 1, aId: 1 });
    await db.update(fkA).set({ bId: 1 });
    await seedLinkedRows(db);

    await truncateAll(db);

    expect(await db.$count(fkA)).toBe(0);
    expect(await db.$count(fkB)).toBe(0);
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
    expect(await replicationRole(db)).toBe("origin");
  });

  it("leaves foreign keys enforced in the caller's transaction", async () => {
    const role = await db.transaction(async (trx) => {
      await truncateAll(trx);
      return replicationRole(trx);
    });
    expect(role).toBe("origin");
  });
});
