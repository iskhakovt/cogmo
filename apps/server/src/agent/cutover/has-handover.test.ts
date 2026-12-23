import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it, onTestFinished } from "vitest";
import * as schema from "../../db/schemas.js";
import { createTestDatabase } from "../../test/pglite.js";
import { orchestrationCutovers } from "../store/schema.js";
import { hasHandover } from "./has-handover.js";

describe("hasHandover", () => {
  it("is false on a database without the table", { timeout: 30_000 }, async () => {
    const client = new PGlite();
    onTestFinished(() => client.close());
    expect(await hasHandover(drizzle({ client, schema }))).toBe(false);
  });

  it("is false on an empty table, and true once it holds a row", async () => {
    const { db, close } = await createTestDatabase();
    onTestFinished(close);
    expect(await hasHandover(db)).toBe(false);

    await db
      .insert(orchestrationCutovers)
      .values({ kind: "inngest_to_temporal", status: "done", namespaceId: "namespace-1" });

    expect(await hasHandover(db)).toBe(true);
  });
});
