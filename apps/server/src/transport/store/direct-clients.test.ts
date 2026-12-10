import { sql } from "drizzle-orm";
import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectOk, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleDirectClientStore } from "./direct-clients.js";
import { directClients, directReplyCursors } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleDirectClientStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const REVOKED_AT = new Date("2026-12-08T12:00:00.000Z");
const LATER = new Date("2026-12-09T12:00:00.000Z");

function add(name: string, tokenHash: string) {
  return tx((trx) => store.insertDirectClient(trx, { name, tokenHash }));
}

function revoke(name: string, now: Date) {
  return tx((trx) => store.revokeDirectClient(trx, { name, now }));
}

function lock(tokenHash: string) {
  return tx((trx) => store.lockActiveDirectClient(trx, tokenHash));
}

function cursors() {
  return db
    .select({
      clientId: directReplyCursors.clientId,
      nextPosition: directReplyCursors.nextPosition,
    })
    .from(directReplyCursors);
}

const rejected = (statement: Promise<unknown>) =>
  statement.then(
    () => null,
    (error: unknown) => error,
  );

describe("DrizzleDirectClientStore", () => {
  describe("insertDirectClient", () => {
    it("inserts an active client and its reply cursor at position 0", async () => {
      const { id } = expectOk(await add("console", "h1"));
      expect(await tx((trx) => store.listDirectClients(trx))).toEqual([
        { id, name: "console", status: "active", createdAt: expect.any(Date), revokedAt: null },
      ]);
      expect(await cursors()).toEqual([{ clientId: id, nextPosition: 0 }]);
    });

    it("refuses a name an active client holds and writes nothing", async () => {
      expectOk(await add("console", "h1"));
      expect(await add("console", "h2")).toEqual(err({ kind: "name_taken" }));
      expect(await tx((trx) => store.listDirectClients(trx))).toHaveLength(1);
      expect(await cursors()).toHaveLength(1);
    });

    it("adds a revoked client's name again as a new client with its own cursor", async () => {
      const first = expectOk(await add("console", "h1"));
      expectOk(await revoke("console", REVOKED_AT));
      const second = expectOk(await add("console", "h2"));
      expect(second.id).not.toBe(first.id);
      expect(await tx((trx) => store.listDirectClients(trx))).toMatchObject([
        { id: first.id, status: "revoked" },
        { id: second.id, status: "active" },
      ]);
      expect(await cursors()).toEqual(
        expect.arrayContaining([
          { clientId: first.id, nextPosition: 0 },
          { clientId: second.id, nextPosition: 0 },
        ]),
      );
      expect(await lock("h1")).toBeUndefined();
      expect(await lock("h2")).toEqual({ id: second.id });
    });
  });

  describe("rotateDirectClientToken", () => {
    it("replaces the active client's token hash", async () => {
      const { id } = expectOk(await add("console", "h1"));
      expect(
        expectOk(
          await tx((trx) =>
            store.rotateDirectClientToken(trx, { name: "console", tokenHash: "h2" }),
          ),
        ),
      ).toEqual({ id });
      expect(await lock("h1")).toBeUndefined();
      expect(await lock("h2")).toEqual({ id });
    });

    it("reports not_found for an unknown name", async () => {
      expect(
        await tx((trx) => store.rotateDirectClientToken(trx, { name: "ghost", tokenHash: "h2" })),
      ).toEqual(err({ kind: "not_found" }));
    });

    it("reports not_found for a revoked name and leaves its hash alone", async () => {
      expectOk(await add("console", "h1"));
      expectOk(await revoke("console", REVOKED_AT));
      expect(
        await tx((trx) => store.rotateDirectClientToken(trx, { name: "console", tokenHash: "h2" })),
      ).toEqual(err({ kind: "not_found" }));
      expect(await db.select({ tokenHash: directClients.tokenHash }).from(directClients)).toEqual([
        { tokenHash: "h1" },
      ]);
    });
  });

  describe("revokeDirectClient", () => {
    it("moves the active client to revoked and stamps revoked_at", async () => {
      const { id } = expectOk(await add("console", "h1"));
      expect(expectOk(await revoke("console", REVOKED_AT))).toEqual({ id });
      expect(await tx((trx) => store.listDirectClients(trx))).toMatchObject([
        { id, status: "revoked", revokedAt: REVOKED_AT },
      ]);
      expect(await lock("h1")).toBeUndefined();
    });

    it("reports not_found for an unknown name", async () => {
      expect(await revoke("ghost", REVOKED_AT)).toEqual(err({ kind: "not_found" }));
    });

    it("reports not_found for an already-revoked name and keeps its revoked_at", async () => {
      expectOk(await add("console", "h1"));
      expectOk(await revoke("console", REVOKED_AT));
      expect(await revoke("console", LATER)).toEqual(err({ kind: "not_found" }));
      expect(await tx((trx) => store.listDirectClients(trx))).toMatchObject([
        { revokedAt: REVOKED_AT },
      ]);
    });
  });

  describe("lockActiveDirectClient", () => {
    it("finds the active client by token hash", async () => {
      const { id } = expectOk(await add("console", "h1"));
      expect(await lock("h1")).toEqual({ id });
    });

    it("finds nothing for an unknown hash", async () => {
      expectOk(await add("console", "h1"));
      expect(await lock("h9")).toBeUndefined();
    });
  });

  describe("chk_direct_clients_revoked_at", () => {
    it("rejects a revoked row without revoked_at", async () => {
      expectOk(await add("console", "h1"));
      expectPgError(
        await rejected(
          db.execute(sql`UPDATE direct_clients SET status = 'revoked' WHERE name = 'console'`),
        ),
        "23514",
        "chk_direct_clients_revoked_at",
      );
    });

    it("rejects an active row with revoked_at", async () => {
      expectOk(await add("console", "h1"));
      expectPgError(
        await rejected(
          db.execute(sql`UPDATE direct_clients SET revoked_at = now() WHERE name = 'console'`),
        ),
        "23514",
        "chk_direct_clients_revoked_at",
      );
    });
  });
});
