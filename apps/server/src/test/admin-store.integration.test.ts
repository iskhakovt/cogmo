/// <reference path="../../test/vitest.d.ts" />

/**
 * Integration coverage for AgentStore against real Postgres (postgres-js),
 * complementing PGlite unit tests. The high-value checks are the ones where the
 * two can diverge, or where the assertion is about DDL the unit tier never runs:
 * `listConversationsForUser` (PGlite and postgres-js differ on
 * correlated-subquery TIMESTAMPTZ marshaling) and the `conversation_summaries`
 * read/write path, whose ordering, `xmax`-based conflict discrimination and
 * composite unique all come from the real migration rather than `pushSchema`.
 * NULLS-NOT-DISTINCT uniqueness on `profiles` and the real alias index are along
 * for the ride.
 *
 * Uses the file's own integration database (`fileDatabaseUrl()`).
 * Every row uses a test-scoped random suffix so we never touch seeded data.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { err } from "neverthrow";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteProfileClass } from "../agent/core-memory/delete-profile-class.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { transactor } from "../db/index.js";
import * as schema from "../db/schemas.js";
import { commitIfOk } from "../db/transactor.js";
import { expectDefined, expectOk } from "./assertions.js";
import { fileDatabaseUrl } from "./integration-file.js";

const SUITE = randomBytes(4).toString("hex"); // unique per test run — no collision with seed data
const name = (tag: string) => `it-${SUITE}-${tag}`;
const TEST_MODEL = "claude-sonnet-4-6";

let sql: ReturnType<typeof postgres>;
let tx: ReturnType<typeof transactor>;
let store: DrizzleAgentStore;

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 4 });
  tx = transactor(drizzle(sql, { schema }));
  store = new DrizzleAgentStore();
});

afterAll(async () => {
  await sql.end();
});

describe("AgentStore admin (real Postgres)", () => {
  it("profiles(user_id, name) is UNIQUE NULLS NOT DISTINCT", async () => {
    await tx((trx) =>
      store
        .createProfile(trx, {
          userId: null,
          name: name("org-A"),
          basePrompt: "p",
          model: "m",
          toolSet: [],
        })
        .then(expectOk),
    );
    // Same (null, name) must collide even though PG normally treats NULLs as distinct
    const dup = await tx((trx) =>
      store.createProfile(trx, {
        userId: null,
        name: name("org-A"),
        basePrompt: "p2",
        model: "m2",
        toolSet: [],
      }),
    );
    expect(dup).toEqual(err({ kind: "profile_name_taken" }));

    // Same name under a user: allowed
    const { id: userId } = await tx((trx) => store.createUser(trx));
    await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: name("org-A"),
          basePrompt: "p",
          model: "m",
          toolSet: [],
        })
        .then(expectOk),
    );
  });

  it("listConversationsForUser returns alias + preview + real Date timestamp", async () => {
    const { id: userId } = await tx((trx) => store.createUser(trx));
    const { id: profileId } = await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: name("listconv"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        })
        .then(expectOk),
    );
    const { id: c1 } = await tx((trx) =>
      store.createConversation(trx, { userId, profileId, isPrivate: true }),
    );
    const { id: c2 } = await tx((trx) =>
      store.createConversation(trx, { userId, profileId, isPrivate: true }),
    );
    const inboundId = "019d0000-0000-7000-8000-000000000001";
    await tx((trx) =>
      store.insertMessage(trx, {
        conversationId: c1,
        role: "user",
        content: "first thread message",
        profileId,
        model: TEST_MODEL,
        lastInboundMessageId: inboundId,
        firstInboundMessageId: null,
      }),
    );
    await tx((trx) =>
      store.insertMessage(trx, {
        conversationId: c2,
        role: "user",
        content: "grocery shopping for saturday",
        profileId,
        model: TEST_MODEL,
        lastInboundMessageId: inboundId,
        firstInboundMessageId: null,
      }),
    );
    await tx((trx) => store.setAlias(trx, userId, c2, name("groceries")).then(expectOk));

    const list = await tx((trx) => store.listConversationsForUser(trx, userId));
    expect(list).toHaveLength(2);

    const aliased = list.find((c) => c.id === c2);
    expect(aliased?.alias).toBe(name("groceries"));
    expect(aliased?.lastMessagePreview).toContain("grocery");
    // Critical: correlated-subquery TIMESTAMPTZ must arrive as a Date, not an ISO string
    expect(aliased?.lastMessageAt).toBeInstanceOf(Date);

    const plain = list.find((c) => c.id === c1);
    expect(plain?.alias).toBeNull();
  });

  it("listConversationsForUser excludes non-private and other users", async () => {
    const { id: u1 } = await tx((trx) => store.createUser(trx));
    const { id: u2 } = await tx((trx) => store.createUser(trx));
    const { id: profileId } = await tx((trx) =>
      store
        .createProfile(trx, {
          userId: u1,
          name: name("scope"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        })
        .then(expectOk),
    );
    const mine = (
      await tx((trx) => store.createConversation(trx, { userId: u1, profileId, isPrivate: true }))
    ).id;
    const theirs = (
      await tx((trx) => store.createConversation(trx, { userId: u2, profileId, isPrivate: true }))
    ).id;
    const group = (
      await tx((trx) => store.createConversation(trx, { userId: u1, profileId, isPrivate: false }))
    ).id;
    const inboundId = "019d0000-0000-7000-8000-000000000001";
    for (const id of [mine, theirs, group]) {
      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId: id,
          role: "user",
          content: `seed-${id}`,
          profileId,
          model: TEST_MODEL,
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
        }),
      );
    }

    const list = await tx((trx) => store.listConversationsForUser(trx, u1));
    expect(list.map((c) => c.id)).toEqual([mine]);
  });

  it("setAlias round-trip + unique-alias collision across conversations", async () => {
    const { id: userId } = await tx((trx) => store.createUser(trx));
    const { id: profileId } = await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: name("alias"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        })
        .then(expectOk),
    );
    const c1 = (
      await tx((trx) => store.createConversation(trx, { userId, profileId, isPrivate: true }))
    ).id;
    const c2 = (
      await tx((trx) => store.createConversation(trx, { userId, profileId, isPrivate: true }))
    ).id;

    await tx((trx) => store.setAlias(trx, userId, c1, name("work")).then(expectOk));
    expect(await tx((trx) => store.findConversationByAlias(trx, userId, name("work")))).toEqual({
      conversationId: c1,
    });

    // Upsert on same conversation — alias replaces, old alias becomes unresolvable
    await tx((trx) => store.setAlias(trx, userId, c1, name("dayjob")).then(expectOk));
    expect(
      await tx((trx) => store.findConversationByAlias(trx, userId, name("work"))),
    ).toBeUndefined();
    expect(await tx((trx) => store.findConversationByAlias(trx, userId, name("dayjob")))).toEqual({
      conversationId: c1,
    });

    // Cross-conversation collision → 23505 → alias_taken, and the caller's
    // transaction is still usable after the store's savepoint rolled back.
    const taken = await tx(async (trx) => {
      const result = await store.setAlias(trx, userId, c2, name("dayjob"));
      await store.setAlias(trx, userId, c2, name("nightjob")).then(expectOk);
      return result;
    });
    expect(taken).toEqual(err({ kind: "alias_taken" }));
    expect(await tx((trx) => store.findConversationByAlias(trx, userId, name("nightjob")))).toEqual(
      { conversationId: c2 },
    );
  });

  describe("a rename beside a running turn", () => {
    async function namedConversation() {
      const { id: userId } = await tx((trx) => store.createUser(trx));
      const { id: profileId } = await tx((trx) =>
        store
          .createProfile(trx, {
            userId,
            name: name("rename"),
            basePrompt: "p",
            model: TEST_MODEL,
            toolSet: [],
          })
          .then(expectOk),
      );
      const { id: conversationId } = await tx((trx) =>
        store.createConversation(trx, { userId, profileId, isPrivate: true }),
      );
      await tx((trx) => store.setAlias(trx, userId, conversationId, name("old")).then(expectOk));
      return { userId, profileId, conversationId };
    }

    it("lets the turn write its rows while the rename is open", async () => {
      const { userId, profileId, conversationId } = await namedConversation();

      await tx(async (rename) => {
        await store.setAlias(rename, userId, conversationId, name("new")).then(expectOk);
        // The turn's own transaction, on another connection.
        await tx(async (turn) => {
          await turn.execute(drizzleSql`SET LOCAL lock_timeout = '1s'`);
          await store.insertMessage(turn, {
            conversationId,
            role: "assistant",
            content: "reply",
            profileId,
            model: TEST_MODEL,
            lastInboundMessageId: randomUUID(),
            firstInboundMessageId: null,
          });
        });
      });

      expect(await tx((trx) => store.getAliasForConversation(trx, userId, conversationId))).toBe(
        name("new"),
      );
    });

    it("finds the conversation by name and renames it across a turn's exit write", async () => {
      const { userId, conversationId } = await namedConversation();

      const rename = await tx(async (turn) => {
        await store.lockConversationForTurn(turn, conversationId);
        expect(await tx((trx) => store.findConversationByAlias(trx, userId, name("old")))).toEqual({
          conversationId,
        });
        // Not awaited here: it may wait for this transaction.
        return { done: tx((trx) => store.setAlias(trx, userId, conversationId, name("new"))) };
      });

      expectOk(await rename.done);
      expect(await tx((trx) => store.findConversationByAlias(trx, userId, name("new")))).toEqual({
        conversationId,
      });
    });

    it("lets a turn's exit write land after a rename that commits under its snapshot", async () => {
      const { userId, conversationId } = await namedConversation();
      let renamed = false;

      const locked = await tx(async (turn) => {
        await store.getConversation(turn, conversationId);
        if (!renamed) {
          renamed = true;
          await tx((trx) =>
            store.setAlias(trx, userId, conversationId, name("new")).then(expectOk),
          );
        }
        return store.lockConversationForTurn(turn, conversationId);
      });

      expect(locked?.conversationId).toBe(conversationId);
    });
  });

  it("commitIfOk rolls back a top-level transaction whose callback returns Err", async () => {
    const { id: userId } = await tx((trx) => store.createUser(trx));

    const result = await commitIfOk(tx, async (trx) => {
      await store
        .createProfile(trx, {
          userId,
          name: name("rolled-back"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        })
        .then(expectOk);
      return err({ kind: "rejected" } as const);
    });

    expect(result).toEqual(err({ kind: "rejected" }));
    const profiles = await tx((trx) => store.listProfiles(trx, userId));
    expect(profiles.filter((p) => p.name === name("rolled-back"))).toEqual([]);
  });
});

describe("holdProfileMark (real Postgres)", () => {
  const seed = () =>
    tx(async (trx) => {
      const { id: userId } = await store.createUser(trx);
      const profile = expectOk(
        await store.createProfile(trx, {
          userId,
          name: name("held"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        }),
      );
      return profile.id;
    });

  it("sees a mark committed after its transaction's snapshot, by a retry", async () => {
    const id = await seed();
    let attempts = 0;
    const held = await tx(async (trx) => {
      attempts += 1;
      await store.getProfile(trx, id);
      if (attempts === 1) await tx((other) => store.markProfilePrivate(other, id));
      return store.holdProfileMark(trx, id);
    });
    expect({ held, attempts }).toEqual({ held: { private: true }, attempts: 2 });
  });

  it("keeps a mark waiting until its transaction ends", async () => {
    const id = await seed();
    const order: string[] = [];
    let marking: Promise<unknown> | undefined;
    await tx(async (trx) => {
      expect(await store.holdProfileMark(trx, id)).toEqual({ private: false });
      marking = tx((other) => store.markProfilePrivate(other, id)).then(() => order.push("mark"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      order.push("switch");
    });
    await marking;
    expect(order).toEqual(["switch", "mark"]);
  });
});

describe("a scope saved while its class is deleted (real Postgres)", () => {
  async function seed() {
    const userId = (await tx((trx) => store.createUser(trx))).id;
    const className = "shared";
    const profileId = await tx(async (trx) => {
      expectOk(await store.createProfileClass(trx, { userId, name: className, description: "x" }));
      const profile = expectOk(
        await store.createProfile(trx, {
          userId,
          name: name("scoped"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        }),
      );
      return profile.id;
    });
    const memoryScope = {
      compartments: ["personal"],
      trust: ["any" as const],
      profileClasses: [className],
    };
    /** Save the scope as `profiles.update` does; `meanwhile` runs before the commit. */
    const save = (meanwhile: () => Promise<void>) =>
      tx(async (trx) => {
        const missing = await store.holdProfileClasses(trx, userId, [className]);
        if (missing === null) expectOk(await store.updateProfile(trx, profileId, { memoryScope }));
        await meanwhile();
        return missing;
      });
    const remove = (meanwhile: () => Promise<void>) =>
      tx(async (trx) => {
        const res = await deleteProfileClass(trx, store, {
          userId,
          name: className,
          confirm: true,
        });
        await meanwhile();
        return res.isOk() ? "deleted" : res.error.kind;
      });
    return { save, remove };
  }

  const nothing = async () => {};
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 200));

  it("refuses the delete when the save commits first", async () => {
    const { save, remove } = await seed();
    let removing: Promise<string> | undefined;
    const missing = await save(async () => {
      removing ??= remove(nothing);
      await pause();
    });
    expect({ missing, removed: await removing }).toEqual({ missing: null, removed: "in_use" });
  });

  it("refuses the save when the delete commits first", async () => {
    const { save, remove } = await seed();
    let saving: Promise<string | null> | undefined;
    const removed = await remove(async () => {
      saving ??= save(nothing);
      await pause();
    });
    expect({ removed, missing: await saving }).toEqual({ removed: "deleted", missing: "shared" });
  });
});

describe("conversation summaries (real Postgres)", () => {
  const INBOUND = "019d0000-0000-7000-8000-0000000000ff";

  async function seed(messageCount: number) {
    const { id: userId } = await tx((trx) => store.createUser(trx));
    const { id: profileId } = await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: name(`summaries-${randomBytes(3).toString("hex")}`),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        })
        .then(expectOk),
    );
    const conversationId = (
      await tx((trx) => store.createConversation(trx, { userId, profileId, isPrivate: true }))
    ).id;
    const ids: string[] = [];
    for (let i = 0; i < messageCount; i++) {
      const row = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `m${i}`,
          lastInboundMessageId: INBOUND,
          firstInboundMessageId: null,
          profileId,
          model: TEST_MODEL,
        }),
      );
      ids.push(row.id);
    }
    return { conversationId, ids };
  }

  const write = (conversationId: string, throughMessageId: string, summary: string) =>
    tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary,
        throughMessageId,
        messagesSummarized: 1,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );

  it("reads back the widest summary, not the last written", async () => {
    // The ordering is served by scanning the composite unique backwards, which
    // is DDL from the migration rather than anything `pushSchema` infers, and
    // it compares real `uuid` values rather than PGlite's.
    const { conversationId, ids } = await seed(4);
    await write(conversationId, expectDefined(ids[2]), "wider, written first");
    await write(conversationId, expectDefined(ids[0]), "narrower, written second");

    const latest = await tx((trx) => store.getLatestSummary(trx, conversationId));
    expect(latest?.summary).toBe("wider, written first");
  });

  it("discriminates insert from conflict-update via xmax on the real driver", async () => {
    // `(xmax = 0)` is a system-column read that has to survive postgres-js's
    // result marshaling as a boolean; the `kind` contract the whole
    // idempotency story rests on is exactly this value.
    const { conversationId, ids } = await seed(2);

    const first = await write(conversationId, expectDefined(ids[0]), "written once");
    const second = await write(conversationId, expectDefined(ids[0]), "a retry's text");

    expect(first.kind).toBe("new");
    expect(second.kind).toBe("recovered");
    expect(second.row.id).toBe(first.row.id);
    expect(second.row.summary).toBe("written once");
  });

  it("cuts history at the summary's message using real uuidv7 ordering", async () => {
    // `gt(messages.id, cutoff)` is an ordering predicate over time-ordered
    // uuids, and the column mapper runs on the production binder here.
    const { conversationId, ids } = await seed(5);

    const after = await tx((trx) =>
      store.getHistoryAfter(trx, conversationId, expectDefined(ids[1])),
    );

    expect(after.map((m) => m.id)).toEqual(ids.slice(2));
    expect(after.map((m) => m.content)).toEqual(["m2", "m3", "m4"]);
  });

  it("carries the composite unique that makes the idempotency key work", async () => {
    // Read the catalog rather than provoking a violation: Drizzle wraps query
    // errors as `Failed query: <sql>` and puts the constraint name on the
    // `cause`, so asserting on a thrown message couples the test to that
    // wrapping instead of to the DDL it means to check. The `ON CONFLICT`
    // target is only an idempotency key if the migration actually created it.
    const rows = await sql<{ contype: string }[]>`
      SELECT contype::text FROM pg_constraint
      WHERE conname = 'uq_conversation_summaries_conv_through'
        AND conrelid = 'conversation_summaries'::regclass
    `;
    expect(rows.map((r) => r.contype)).toEqual(["u"]);
  });
});

describe("messages.content tool inputs (real Postgres)", () => {
  // The unit tier round-trips through PGlite's driver. Production writes the
  // `jsonbZod` text through postgres-js's parameter binder and reads the row
  // back through its jsonb parser, so this is where a double-encoded write or
  // a parser that rebuilds objects in some other order would show.
  it("reads a tool_use input back in canonical key order, byte-identical to the loop's block", async () => {
    const { id: userId } = await tx((trx) => store.createUser(trx));
    const { id: profileId } = await tx((trx) =>
      store
        .createProfile(trx, {
          userId,
          name: name("tool-input-order"),
          basePrompt: "p",
          model: TEST_MODEL,
          toolSet: [],
        })
        .then(expectOk),
    );
    const { id: conversationId } = await tx((trx) =>
      store.createConversation(trx, { userId, profileId, isPrivate: true }),
    );
    // Emission order, unsorted at both depths.
    const input = {
      prompt: "a cat",
      model: "flux",
      options: { seed: 7, guidance_scale: 3, loras: [{ weight: 1, path: "x" }] },
      aspect_ratio: "1:1",
    };

    await tx((trx) =>
      store.insertMessages(trx, {
        conversationId,
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "generate_image", input }],
          },
        ],
        lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
        lastMessageOutputTokens: 10,
        profileId,
        model: TEST_MODEL,
      }),
    );

    // The row holds a real jsonb array (not a JSON string), with the input's
    // keys in Postgres's own order: length first, then bytewise.
    const [stored] = await sql<{ type: string; keys: string[] }[]>`
      SELECT jsonb_typeof(content) AS type,
             ARRAY(SELECT jsonb_object_keys(content->0->'input')) AS keys
      FROM messages WHERE conversation_id = ${conversationId}
    `;
    expect(stored).toEqual({ type: "array", keys: ["model", "prompt", "options", "aspect_ratio"] });

    const history = await tx((trx) => store.listMessages(trx, conversationId));
    const block = expectDefined(history[0]?.content[0]);
    expect(JSON.stringify(block)).toBe(
      '{"type":"tool_use","id":"t1","name":"generate_image","input":{"aspect_ratio":"1:1","model":"flux","options":{"guidance_scale":3,"loras":[{"path":"x","weight":1}],"seed":7},"prompt":"a cat"}}',
    );
  });
});
