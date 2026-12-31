import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedUser } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { DrizzlePendingMemoryStore } from "./pending-memories.js";
import { DrizzleProfileClassStore } from "./profile-classes.js";
import { DrizzleProfileStore } from "./profiles.js";
import { pendingMemories } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzlePendingMemoryStore();
const profileClassStore = new DrizzleProfileClassStore();
const profileStore = new DrizzleProfileStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

describe("DrizzlePendingMemoryStore", () => {
  describe("pending_memories", () => {
    /** A profile of `userId`, who has a class `general`. */
    async function stagingProfile(userId: string) {
      await tx((trx) =>
        profileClassStore
          .createProfileClass(trx, { userId, name: "general", description: "x" })
          .then(expectOk),
      );
      return tx((trx) =>
        profileStore
          .createProfile(trx, { userId, name: "p", basePrompt: "p", model: "m", toolSet: [] })
          .then(expectOk),
      );
    }

    async function stageOf(userId: string, profileId: string, origin: MemoryOrigin) {
      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId,
          origin,
          content: "a fact",
          source: "live_retain",
        }),
      );
    }

    async function staged(userId: string) {
      const rows = await tx((trx) => store.getPendingMemories(trx, userId));
      return rows.map(({ origin, profileId }) => ({ origin, profileId }));
    }

    it("stages a row with content + source and returns its id", async () => {
      const userId = await seedUser(tx);

      const { id } = await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "homelab IP is 10.0.10.10",
          source: "live_retain",
        }),
      );

      expect(id).toMatch(/^[0-9a-f-]{36}$/);

      const rows = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id,
        content: "homelab IP is 10.0.10.10",
        context: null,
        source: "live_retain",
        origin: { kind: "unclassed" },
        skillName: null,
      });
      expect(rows[0]!.createdAt).toBeInstanceOf(Date);
    });

    it("stages a skill's row naming the skill", async () => {
      const userId = await seedUser(tx);

      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "the build is green",
          source: "skill",
          skillName: "ci_watch",
        }),
      );

      const rows = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(rows).toMatchObject([{ source: "skill", skillName: "ci_watch" }]);
    });

    it("types a skill row as naming its skill", () => {
      type StageParams = Parameters<DrizzlePendingMemoryStore["stagePendingMemory"]>[1];
      // @ts-expect-error — a skill row names its skill
      const nameless: StageParams = { userId: "u", profileId: null, content: "x", source: "skill" };
      expect(nameless.source).toBe("skill");
    });

    it.each<MemoryOrigin>([
      { kind: "class", name: "intimate" },
      { kind: "unclassed" },
      { kind: "unknown" },
    ])("keeps the origin a row was staged with: $kind", async (origin) => {
      const userId = await seedUser(tx);
      const profile = await stagingProfile(userId);
      await stageOf(userId, profile.id, origin);

      // The profile's class is another one by the time the row is read, then none.
      await tx((trx) => profileStore.setProfileClass(trx, profile.id, "general").then(expectOk));
      expect(await staged(userId)).toEqual([{ origin, profileId: profile.id }]);
      await tx((trx) => profileStore.setProfileClass(trx, profile.id, null).then(expectOk));
      expect(await staged(userId)).toEqual([{ origin, profileId: profile.id }]);

      await tx((trx) => profileStore.deleteProfile(trx, profile.id).then(expectOk));
      expect(await staged(userId)).toEqual([{ origin, profileId: null }]);
    });

    it("refuses a class's row without the name, and a name on any other", async () => {
      const userId = await seedUser(tx);
      const violation = {
        cause: { message: expect.stringMatching(/chk_pending_memories_origin/) },
      };
      const row = { userId, content: "x", source: "live_retain" as const };
      await expect(
        db.insert(pendingMemories).values({ ...row, origin: "class" }),
      ).rejects.toMatchObject(violation);
      await expect(
        db.insert(pendingMemories).values({ ...row, origin: "unclassed", profileClass: "general" }),
      ).rejects.toMatchObject(violation);
    });

    it("getPendingMemories scopes the profile JOIN by user_id — no cross-user class contamination", async () => {
      // Defence in depth: if a `pending_memories.profile_id` ever
      // points at a profile owned by a different user (manual SQL,
      // future bug, restored backup), the JOIN must NOT surface that
      // user's `profile_class`, nor take the row for an unclassed one: its
      // origin is unknown.
      const userA = await seedUser(tx);
      const userB = await seedUser(tx);
      // Create a class + profile under userB.
      await tx((trx) =>
        profileClassStore
          .createProfileClass(trx, { userId: userB, name: "intimate", description: "x" })
          .then(expectOk),
      );
      const profileB = await tx((trx) =>
        profileStore
          .createProfile(trx, {
            userId: userB,
            name: "p",
            basePrompt: "p",
            model: "m",
            toolSet: [],
          })
          .then(expectOk),
      );
      await tx((trx) => profileStore.setProfileClass(trx, profileB.id, "intimate").then(expectOk));
      // Stage a pending row for userA but maliciously pointing at userB's profile.
      // This shape can't arise via the supported store API, but we simulate
      // it via a raw insert to test the JOIN's defence.
      await db.execute(sql`
        INSERT INTO pending_memories (user_id, profile_id, content, source, origin)
        VALUES (${userA}::uuid, ${profileB.id}::uuid, 'cross-user payload', 'live_retain', 'unknown')
      `);

      const rows = await tx((trx) => store.getPendingMemories(trx, userA));
      expect(rows).toHaveLength(1);
      // Class MUST NOT leak across the user boundary even though the
      // profile_id points at a real (other-user) profile with a class.
      expect(rows[0]?.origin).toEqual({ kind: "unknown" });
      // Nor does the profile, whose memory rules the drain would apply.
      expect(rows[0]?.profileId).toBeNull();
    });

    it("getPendingMemories filters before its limit, so excluded rows never fill a batch", async () => {
      const userId = await seedUser(tx);
      const mk = (name: string) =>
        tx((trx) =>
          profileStore
            .createProfile(trx, { userId, name, basePrompt: "p", model: "m", toolSet: [] })
            .then(expectOk),
        );
      const own = await mk("third-party");
      const other = await mk("main");
      for (let i = 0; i < 101; i++) {
        await tx((trx) =>
          store.stagePendingMemory(trx, {
            userId,
            profileId: other.id,
            origin: { kind: "unclassed" },
            content: `first-party fact ${i}`,
            source: "live_retain",
          }),
        );
      }
      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: own.id,
          origin: { kind: "unclassed" },
          content: "staged by the third-party profile",
          source: "live_retain",
        }),
      );
      const filter = { stagedBy: own.id };

      const batch = await tx((trx) => store.getPendingMemories(trx, userId, 100, filter));
      const unfiltered = await tx((trx) => store.getPendingMemories(trx, userId, 100));

      expect(batch.map((r) => r.content)).toEqual(["staged by the third-party profile"]);
      expect(unfiltered.map((r) => r.profileId)).not.toContain(own.id);
      expect(await tx((trx) => store.countPendingMemories(trx, userId))).toBe(102);
      expect(await tx((trx) => store.countPendingMemories(trx, userId, filter))).toBe(1);
      expect(
        await tx((trx) => store.countPendingMemories(trx, userId, { sources: ["migration"] })),
      ).toBe(0);
      const [first] = unfiltered;
      const byId = await tx((trx) =>
        store.getPendingMemories(trx, userId, undefined, { ids: [expectDefined(first, "row").id] }),
      );
      expect(byId).toHaveLength(1);
    });

    it("getPendingMemories surfaces an org staging profile, which has no class", async () => {
      const userId = await seedUser(tx);
      const org = await tx((trx) =>
        profileStore
          .createProfile(trx, {
            userId: null,
            name: "org",
            basePrompt: "p",
            model: "m",
            toolSet: [],
          })
          .then(expectOk),
      );
      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: org.id,
          origin: { kind: "unclassed" },
          content: "staged by the org profile",
          source: "live_retain",
        }),
      );

      const [row] = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(row?.profileId).toBe(org.id);
      expect(row?.origin).toEqual({ kind: "unclassed" });
    });

    it("preserves optional context", async () => {
      const userId = await seedUser(tx);

      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "wife's birthday is March 15",
          context: "while planning a gift",
          source: "live_retain",
        }),
      );

      const rows = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(rows[0]?.context).toBe("while planning a gift");
    });

    it("returns rows ordered oldest-first (FIFO)", async () => {
      const userId = await seedUser(tx);

      const { id: first } = await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "first",
          source: "live_retain",
        }),
      );
      // Brief delay so created_at differs measurably under PGlite.
      await new Promise((r) => setTimeout(r, 5));
      const { id: second } = await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "second",
          source: "migration",
        }),
      );

      const rows = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(rows.map((r) => r.id)).toEqual([first, second]);
    });

    it("respects the limit parameter and returns the oldest rows first", async () => {
      const userId = await seedUser(tx);

      for (let i = 0; i < 5; i++) {
        await tx((trx) =>
          store.stagePendingMemory(trx, {
            userId,
            profileId: null,
            origin: { kind: "unclassed" },
            content: `fact ${i}`,
            source: "live_retain",
          }),
        );
        await new Promise((r) => setTimeout(r, 2));
      }

      const limited = await tx((trx) => store.getPendingMemories(trx, userId, 2));
      expect(limited).toHaveLength(2);
      expect(limited.map((r) => r.content)).toEqual(["fact 0", "fact 1"]);

      const unbounded = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(unbounded).toHaveLength(5);
    });

    it("scopes rows by userId — never returns another user's pending rows", async () => {
      const userA = await seedUser(tx);
      const userB = await seedUser(tx);

      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId: userA,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "A's fact",
          source: "live_retain",
        }),
      );
      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId: userB,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "B's fact",
          source: "live_retain",
        }),
      );

      const rowsA = await tx((trx) => store.getPendingMemories(trx, userA));
      const rowsB = await tx((trx) => store.getPendingMemories(trx, userB));
      expect(rowsA).toHaveLength(1);
      expect(rowsA[0]?.content).toBe("A's fact");
      expect(rowsB).toHaveLength(1);
      expect(rowsB[0]?.content).toBe("B's fact");
    });

    it("deletes specified rows by id", async () => {
      const userId = await seedUser(tx);

      const a = await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "fact A",
          source: "live_retain",
        }),
      );
      const b = await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "fact B",
          source: "live_retain",
        }),
      );

      await tx((trx) => store.deletePendingMemories(trx, [a.id]));

      const remaining = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(remaining.map((r) => r.id)).toEqual([b.id]);
    });

    it("deletePendingMemories with empty list is a no-op", async () => {
      const userId = await seedUser(tx);

      await tx((trx) =>
        store.stagePendingMemory(trx, {
          userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content: "fact",
          source: "live_retain",
        }),
      );

      await tx((trx) => store.deletePendingMemories(trx, []));

      const rows = await tx((trx) => store.getPendingMemories(trx, userId));
      expect(rows).toHaveLength(1);
    });

    it("rejects unknown source values", async () => {
      const userId = await seedUser(tx);

      await expect(
        tx((trx) =>
          store.stagePendingMemory(trx, {
            userId,
            profileId: null,
            origin: { kind: "unclassed" },
            content: "fact",
            source: "bogus" as any,
          }),
        ),
      ).rejects.toThrow();
    });

    it("leaves out rows a private profile staged, by id and in the count, before the limit", async () => {
      const userId = await seedUser(tx);
      const profileOf = (name: string) =>
        tx((trx) =>
          new DrizzleProfileStore()
            .createProfile(trx, { userId, name, basePrompt: "p", model: "m", toolSet: [] })
            .then((r) => r._unsafeUnwrap().id),
        );
      const [closed, shared] = [await profileOf("mail"), await profileOf("work")];
      const stage = (profileId: string | null, content: string) =>
        tx((trx) =>
          store.stagePendingMemory(trx, {
            userId,
            profileId,
            origin: { kind: "unclassed" },
            content,
            source: "live_retain",
          }),
        );
      const held = await stage(closed, "from the mailbox");
      const kept = [await stage(shared, "from work"), await stage(null, "from nowhere")];
      const ids = [held, ...kept].map((r) => r.id);

      await tx((trx) => new DrizzleProfileStore().markProfilePrivate(trx, closed));

      const read = (limit?: number, filter?: Parameters<typeof store.getPendingMemories>[3]) =>
        tx((trx) => store.getPendingMemories(trx, userId, limit, filter));
      expect((await read()).map((r) => r.id)).toEqual(kept.map((r) => r.id));
      expect((await read(1)).map((r) => r.id)).toEqual([kept[0]?.id]);
      expect(await read(undefined, { ids: [held.id] })).toEqual([]);
      expect(await read(undefined, { stagedBy: closed })).toEqual([]);
      expect((await read(undefined, { ids })).map((r) => r.id)).toEqual(kept.map((r) => r.id));
      expect(await tx((trx) => store.countPendingMemories(trx, userId))).toBe(2);
    });
  });
});
