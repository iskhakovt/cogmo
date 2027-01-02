/**
 * The `0158_learned_rule_origin` migration gives each learned rule the user and
 * the origin of the turn it came from, where the rows still say. Runs the
 * committed file over rows in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0158_learned_rule_origin");

const SAM = "01900000-0000-7000-8000-000000000001";
const ALEX = "01900000-0000-7000-8000-000000000002";
const PLAIN = "01900000-0000-7000-8000-000000000011";
const SEALED = "01900000-0000-7000-8000-000000000012";
/** Another user's own profile, which Sam's conversations can't be of today. */
const THEIRS = "01900000-0000-7000-8000-000000000013";

let client: PGlite;
let db: Database;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
  await db.execute(sql`INSERT INTO users (id) VALUES (${SAM})`);
  await db.execute(
    sql`INSERT INTO profile_classes (user_id, name, description, restricted) VALUES (${SAM}, 'sealed', '', true)`,
  );
  await db.execute(sql`
    INSERT INTO profiles (id, user_id, name, base_prompt, model, tool_set, profile_class) VALUES
      (${PLAIN}, NULL, 'plain', '', 'm', '{}', NULL),
      (${SEALED}, ${SAM}, 'sealed', '', 'm', '{}', 'sealed')`);
}, 60_000);

afterEach(async () => {
  await client.close();
});

interface Message {
  role?: "user" | "assistant" | "tool";
  content?: unknown;
  profileId: string;
  origin: string | null;
}

/** A turn that taught `rules` in the transaction that settled it, at `at`. */
async function seedTurn(
  at: string,
  turn: { userId: string; messages: ReadonlyArray<Message>; status?: "applied" | "pending" },
  rules: ReadonlyArray<string>,
): Promise<void> {
  const conversation = sql`(SELECT id FROM conversations ORDER BY id DESC LIMIT 1)`;
  const cursor = sql`(SELECT turn_cursor FROM turn_observations ORDER BY id DESC LIMIT 1)`;
  await db.execute(
    sql`INSERT INTO conversations (user_id, profile_id, is_private) VALUES (${turn.userId}, ${PLAIN}, true)`,
  );
  await db.execute(sql`
    INSERT INTO turn_observations
      (conversation_id, turn_cursor, turn_kind, phase, status, attempts, updated_at)
    VALUES (${conversation}, uuidv7(), 'chat', 'corrections', ${turn.status ?? "applied"}, 0, ${at}::timestamptz)`);
  for (const m of turn.messages) {
    await db.execute(sql`
      INSERT INTO messages
        (conversation_id, role, content, profile_id, model, last_inbound_message_id, output_tokens, origin)
      VALUES (${conversation}, ${m.role ?? "user"}, ${JSON.stringify(m.content ?? "words")}::jsonb,
        ${m.profileId}, 'm', ${cursor}, -1, ${m.origin})`);
  }
  for (const rule of rules) await seedRule(rule, { at });
}

async function seedRule(
  rule: string,
  row: { at?: string; source?: string; status?: string; userId?: string } = {},
): Promise<void> {
  const { at = "2026-01-01T00:00:00Z", source = "correction", status = "live" } = row;
  const retired = status === "retired";
  await db.execute(sql`
    INSERT INTO steering_rules
      (rule, category, status, source, priority, observation_count, stated_at, created_at,
       user_id, quote, retracted_at, retired_reason)
    VALUES (${rule}, 'style', ${status}, ${source}, 100, 1, ${at}::timestamptz, ${at}::timestamptz,
      ${row.userId ?? null}, ${source === "instruction" ? "words" : null},
      ${retired ? at : null}::timestamptz, ${retired ? "removed_by_user" : null})`);
}

async function migrated(): Promise<
  Record<string, { userId: string | null; origin: string | null }>
> {
  await applyFirstMigrations(client, BEFORE + 1);
  const { rows } = await client.query<{
    rule: string;
    user_id: string | null;
    origin: string | null;
  }>("SELECT rule, user_id, origin FROM steering_rules ORDER BY rule");
  return Object.fromEntries(rows.map((r) => [r.rule, { userId: r.user_id, origin: r.origin }]));
}

const OPEN_WORDS: Message = { profileId: PLAIN, origin: "origin:unclassed" };
const SEALED_WORDS: Message = { profileId: SEALED, origin: "profile_class:sealed" };

describe("a rule whose turn is known", () => {
  it("gets the turn's user and the origin its messages have on record", async () => {
    await seedTurn("2026-01-01T00:00:00.000001Z", { userId: SAM, messages: [OPEN_WORDS] }, [
      "open",
    ]);
    // Microseconds apart: the transaction's time names the turn, not the millisecond.
    await seedTurn(
      "2026-01-01T00:00:00.000002Z",
      { userId: SAM, messages: [SEALED_WORDS, { ...SEALED_WORDS, role: "assistant" }] },
      ["sealed", "sealed too"],
    );

    expect(await migrated()).toEqual({
      open: { userId: SAM, origin: "origin:unclassed" },
      sealed: { userId: SAM, origin: "profile_class:sealed" },
      "sealed too": { userId: SAM, origin: "profile_class:sealed" },
    });
  }, 30_000);

  it("gets the class its profile has at the upgrade when its messages have none on record", async () => {
    const unrecorded = (profileId: string) => [{ profileId, origin: null }];
    await seedTurn("2026-01-01T00:00:01Z", { userId: SAM, messages: unrecorded(SEALED) }, [
      "sealed",
    ]);
    await seedTurn("2026-01-01T00:00:02Z", { userId: SAM, messages: unrecorded(PLAIN) }, ["plain"]);

    expect(await migrated()).toEqual({
      plain: { userId: SAM, origin: "origin:unclassed" },
      sealed: { userId: SAM, origin: "profile_class:sealed" },
    });
  }, 30_000);

  it("stays of unknown origin when the turn doesn't settle it", async () => {
    await db.execute(sql`INSERT INTO users (id) VALUES (${ALEX})`);
    await db.execute(sql`
      INSERT INTO profiles (id, user_id, name, base_prompt, model, tool_set)
      VALUES (${THEIRS}, ${ALEX}, 'theirs', '', 'm', '{}')`);
    const harness = [{ type: "text", text: "continue", harness: "continuation" }];
    const turns: Record<string, ReadonlyArray<Message>> = {
      "two origins": [OPEN_WORDS, { ...SEALED_WORDS, role: "assistant" }],
      "another user's profile": [{ profileId: THEIRS, origin: null }],
      "no opening row": [
        { ...OPEN_WORDS, role: "assistant" },
        { ...OPEN_WORDS, content: harness },
      ],
      "no messages": [],
    };
    for (const [i, [rule, messages]] of Object.entries(turns).entries()) {
      await seedTurn(`2026-01-01T00:01:0${i}Z`, { userId: SAM, messages }, [rule]);
    }

    expect(await migrated()).toEqual(
      Object.fromEntries(Object.keys(turns).map((rule) => [rule, { userId: SAM, origin: null }])),
    );
  }, 30_000);

  it("is placed by no turn when two users' turns settled at its instant", async () => {
    await db.execute(sql`INSERT INTO users (id) VALUES (${ALEX})`);
    await seedTurn("2026-01-01T00:00:00Z", { userId: SAM, messages: [OPEN_WORDS] }, ["either's"]);
    await seedTurn("2026-01-01T00:00:00Z", { userId: ALEX, messages: [OPEN_WORDS] }, []);

    expect(await migrated()).toEqual({ "either's": { userId: null, origin: null } });
  }, 30_000);
});

describe("a rule whose turn isn't known", () => {
  async function seedUnplaced(): Promise<void> {
    await seedTurn(
      "2026-02-01T00:00:00Z",
      { userId: SAM, messages: [OPEN_WORDS], status: "pending" },
      ["of an open turn"],
    );
    await seedRule("old", { status: "learning" });
    await seedRule("retired", { status: "retired" });
    await seedRule("merged", { source: "evolution" });
    await seedRule("manual", { source: "manual" });
    await seedRule("seed", { source: "seed", status: "disabled" });
    await seedRule("instruction", { source: "instruction", userId: SAM });
  }

  it("is the only user's, of unknown origin, and every other rule is as it was", async () => {
    await seedUnplaced();
    const rest = async () =>
      (
        await client.query(
          "SELECT to_jsonb(r) - 'user_id' - 'origin' AS rest FROM steering_rules r ORDER BY rule",
        )
      ).rows;
    const before = await rest();

    const sams = { userId: SAM, origin: null };
    const noOnes = { userId: null, origin: null };
    expect(await migrated()).toEqual({
      "of an open turn": sams,
      old: sams,
      retired: sams,
      merged: sams,
      instruction: sams,
      manual: noOnes,
      seed: noOnes,
    });
    expect(await rest()).toEqual(before);
  }, 30_000);

  it("stays without a user where there are two", async () => {
    await db.execute(sql`INSERT INTO users (id) VALUES (${ALEX})`);
    await seedUnplaced();

    const rules = await migrated();
    expect(rules.old).toEqual({ userId: null, origin: null });
    expect(rules.merged).toEqual({ userId: null, origin: null });
    expect(rules.instruction).toEqual({ userId: SAM, origin: null });
  }, 30_000);
});

it("lets an origin be set by hand on a learned rule with a user, and only as a label readers know", async () => {
  await seedRule("learned");
  await seedRule("manual", { source: "manual" });
  await seedRule("instruction", { source: "instruction", userId: SAM });
  await migrated();
  const place = (rule: string, origin: string) =>
    client.query("UPDATE steering_rules SET origin = $2 WHERE rule = $1", [rule, origin]);

  await place("learned", "profile_class:sealed");
  await place("learned", "origin:unclassed");
  await expect(place("learned", "sealed")).rejects.toThrow("chk_steering_rules_lifecycle");
  await expect(place("learned", "profile-class:sealed")).rejects.toThrow(
    "chk_steering_rules_lifecycle",
  );
  await expect(place("learned", "profile_class:")).rejects.toThrow("chk_steering_rules_lifecycle");
  await expect(place("manual", "origin:unclassed")).rejects.toThrow("chk_steering_rules_lifecycle");
  await expect(place("instruction", "origin:unclassed")).rejects.toThrow(
    "chk_steering_rules_lifecycle",
  );
}, 30_000);
