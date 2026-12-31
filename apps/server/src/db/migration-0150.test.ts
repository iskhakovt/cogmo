/**
 * The `0150_wildcard_is_null_handle` migration drops the flag that repeated
 * what a null handle says. Runs the committed file over identities in the
 * shape before it, and resolves each handle after.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";
import { transactor } from "./transactor.js";

const BEFORE = migrationIndex("0150_wildcard_is_null_handle");
const IdRows = executeRowsSchema(z.object({ id: z.string() }));

let client: PGlite;
let db: Database;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
}, 60_000);

afterEach(async () => {
  await client.close();
});

async function insertedId(query: ReturnType<typeof sql>): Promise<string> {
  const [row] = IdRows.parse(await db.execute(query));
  if (row === undefined) throw new Error("nothing inserted");
  return row.id;
}

const channel = (mode: "fixed" | "mapped" | "create") =>
  insertedId(sql`
    INSERT INTO channels (type, credentials, identity_mode)
    VALUES (${mode}, '{}', ${mode}) RETURNING id
  `);

const identity = (userId: string, channelId: string, handle: string | null) =>
  insertedId(sql`
    INSERT INTO user_identities (user_id, channel_id, platform_handle, is_wildcard, auto_created)
    VALUES (${userId}, ${channelId}, ${handle}, ${handle === null}, false) RETURNING id
  `);

describe("migration 0150", { timeout: 30_000 }, () => {
  it("keeps every identity, and each handle resolves as before in every mode", async () => {
    const owner = await insertedId(sql`INSERT INTO users DEFAULT VALUES RETURNING id`);
    const guest = await insertedId(sql`INSERT INTO users DEFAULT VALUES RETURNING id`);
    const fixed = await channel("fixed");
    const mapped = await channel("mapped");
    const create = await channel("create");
    const everyone = await identity(owner, fixed, null);
    const ownerOnMapped = await identity(owner, mapped, "111");
    const guestOnMapped = await identity(guest, mapped, "222");
    // Nothing writes a wildcard here; it admits nobody if one is there.
    await identity(guest, create, null);
    const ownerOnCreate = await identity(owner, create, "111");

    await applyFirstMigrations(client, BEFORE + 1);

    const store = new DrizzleTransportStore();
    const runInTx = transactor(db);
    const resolve = (channelId: string, handle: string) =>
      runInTx((tx) => store.resolveIdentity(tx, channelId, handle));
    expect(await resolve(fixed, "anyone")).toEqual({ identityId: everyone, userId: owner });
    expect(await resolve(mapped, "111")).toEqual({ identityId: ownerOnMapped, userId: owner });
    expect(await resolve(mapped, "222")).toEqual({ identityId: guestOnMapped, userId: guest });
    expect(await resolve(mapped, "333")).toBeUndefined();
    expect(await resolve(create, "111")).toEqual({ identityId: ownerOnCreate, userId: owner });
    expect(await resolve(create, "333")).toBeUndefined();
  });

  it("still refuses a second wildcard on a channel", async () => {
    const owner = await insertedId(sql`INSERT INTO users DEFAULT VALUES RETURNING id`);
    const fixed = await channel("fixed");
    await identity(owner, fixed, null);

    await applyFirstMigrations(client, BEFORE + 1);

    const second = db.execute(sql`
      INSERT INTO user_identities (user_id, channel_id, auto_created)
      VALUES (${owner}, ${fixed}, false)
    `);
    await expect(second).rejects.toMatchObject({ cause: { code: "23505" } });
  });
});
