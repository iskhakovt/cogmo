/**
 * The `0155_notices` migration moves each scheduled run's message into the
 * notices. Runs the committed file over rows in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import { skillResultNotice } from "../transport/deliver-skill-result.js";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";
import { transactor } from "./transactor.js";

const BEFORE = migrationIndex("0155_notices");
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

const aUser = () => insertedId(sql`INSERT INTO users DEFAULT VALUES RETURNING id`);

function aProfile(name: string, userId: string | null, profileClass: string | null) {
  return insertedId(sql`
    INSERT INTO profiles (user_id, name, base_prompt, model, tool_set, profile_class)
    VALUES (${userId}, ${name}, '', 'm', '[]', ${profileClass}) RETURNING id
  `);
}

it("keeps every message with its outcome, and who may be told of it", {
  timeout: 30_000,
}, async () => {
  const user = await aUser();
  const stranger = await aUser();
  await db.execute(
    sql`INSERT INTO profile_classes (user_id, name, description, restricted) VALUES (${user}, 'sealed', '', true)`,
  );
  const plain = await aProfile("plain", null, null);
  const sealed = await aProfile("sealed", user, "sealed");
  const foreign = await aProfile("foreign", stranger, null);
  const conversation = await insertedId(sql`
    INSERT INTO conversations (user_id, profile_id, is_private)
    VALUES (${user}, ${plain}, true) RETURNING id
  `);
  const question = await insertedId(sql`
    INSERT INTO messages
      (conversation_id, role, content, profile_id, model, last_inbound_message_id, output_tokens)
    VALUES (${conversation}, 'user', '"hi"', ${plain}, 'm', uuidv7(), -1) RETURNING id
  `);
  const skill = await insertedId(sql`
    INSERT INTO skills (name, tier, risk_tier, effects, git_sha, inputs)
    VALUES ('rates', 'wasm', 'auto', '{}', 'sha', '{}') RETURNING id
  `);
  /** A run as `profile`, and its message. */
  async function message(
    profile: string,
    row: { status: string; reason?: string; text?: string; shown?: string },
  ) {
    const run = await insertedId(sql`
      INSERT INTO skill_runs (skill_id, trigger, inputs, git_sha, status, recovery_point, shadow, run_as_user_id, run_as_profile_id)
      VALUES (${skill}, 'cron', '{}', 'sha', 'running', 'started', false, ${user}, ${profile}) RETURNING id
    `);
    const id = await insertedId(sql`
      INSERT INTO skill_run_messages (run_id, status, reason, conversation_id, text, shown_message_id, created_at)
      VALUES (${run}, ${row.status}, ${row.reason ?? null},
        ${row.text === undefined ? null : conversation}, ${row.text ?? null}, ${row.shown ?? null},
        '2026-11-01T00:00:00Z')
      RETURNING id
    `);
    return { id, run };
  }
  const shown = await message(plain, { status: "sent", text: "a", shown: question });
  const owed = await message(sealed, { status: "sent", text: "b" });
  const lost = await message(foreign, { status: "failed", reason: "outcome_lost", text: "c" });
  const sending = await message(plain, { status: "sending", text: "d" });
  const skipped = await message(plain, { status: "skipped", reason: "no_reachable_channel" });

  await applyFirstMigrations(client, BEFORE + 1);

  const placed = {
    kind: "skill_result",
    reason: null,
    conversationId: conversation,
    subject: "rates",
    shownMessageId: null,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  };
  const expected = [
    [
      shown,
      {
        ...placed,
        status: "sent",
        text: "a",
        profileId: plain,
        origin: "origin:unclassed",
        shownMessageId: question,
      },
    ],
    [
      owed,
      { ...placed, status: "sent", text: "b", profileId: sealed, origin: "profile_class:sealed" },
    ],
    [
      lost,
      {
        ...placed,
        status: "failed",
        reason: "outcome_lost",
        text: "c",
        profileId: foreign,
        origin: null,
      },
    ],
    [
      sending,
      { ...placed, status: "sending", text: "d", profileId: plain, origin: "origin:unclassed" },
    ],
    [
      skipped,
      {
        ...placed,
        status: "skipped",
        reason: "no_reachable_channel",
        conversationId: null,
        subject: null,
        text: null,
        profileId: null,
        origin: null,
      },
    ],
  ] as const;
  const store = new DrizzleAgentStore();
  await transactor(db)(async (tx) => {
    for (const [{ id, run }, row] of expected) {
      const { key } = skillResultNotice(run);
      expect(await store.findNotice(tx, key)).toEqual({ id, key, ...row });
    }
    const unshown = await store.listUnshownSkillResults(tx, {
      conversationId: conversation,
      turnRowId: skill,
    });
    expect(unshown.map(({ id }) => id)).toEqual([owed.id, lost.id]);
  });
});
