/**
 * The `0157_coding_failures_told` migration over a task and a notice from before
 * it: nothing says which profile delegated the task, and the notice stays told.
 */

import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";

const BEFORE = migrationIndex("0157_coding_failures_told");
const [USER, PROFILE, CONVERSATION, MESSAGE, REPO] = ["1", "2", "3", "4", "5"].map(
  (n) => `01900000-0000-7000-8000-00000000000${n}`,
);

let client: PGlite;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
}, 60_000);

afterEach(async () => {
  await client.close();
});

it("leaves a task's profile unknown, and keeps the turn a notice was told in", {
  timeout: 30_000,
}, async () => {
  await client.exec(`
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO profiles (id, name, base_prompt, model, tool_set)
    VALUES ('${PROFILE}', 'main', '', 'm', '[]');
    INSERT INTO conversations (id, user_id, profile_id, is_private)
    VALUES ('${CONVERSATION}', '${USER}', '${PROFILE}', true);
    INSERT INTO messages (id, conversation_id, role, content, profile_id, model, last_inbound_message_id, output_tokens)
    VALUES ('${MESSAGE}', '${CONVERSATION}', 'user', '"hi"', '${PROFILE}', 'm', '${USER}', 0);
    INSERT INTO notices (kind, key, status, conversation_id, text, subject, profile_id, shown_message_id)
    VALUES ('skill_result', 'k', 'sent', '${CONVERSATION}', 't', 's', '${PROFILE}', '${MESSAGE}');
    INSERT INTO coding_repos (id, name, local_path, default_branch, remote_url, allowed_backends,
      verify_command, author_runs_code, task_token_budget, task_wall_time_seconds, max_concurrent_tasks)
    VALUES ('${REPO}', 'r', '/r', 'main', 'u', '{claude}', 'true', true, 1, 1, 1);
    INSERT INTO coding_tasks (repo_id, conversation_id, goal, trigger_source, backend, status)
    VALUES ('${REPO}', '${CONVERSATION}', 'g', 'user', 'claude', 'queued');
  `);

  await applyFirstMigrations(client, BEFORE + 1);

  const tasks = await client.query("SELECT profile_id, origin, goal FROM coding_tasks");
  expect(tasks.rows).toEqual([{ profile_id: null, origin: null, goal: "g" }]);
  const told = await client.query("SELECT status, shown_message_id FROM notices");
  expect(told.rows).toEqual([{ status: "sent", shown_message_id: MESSAGE }]);
});
