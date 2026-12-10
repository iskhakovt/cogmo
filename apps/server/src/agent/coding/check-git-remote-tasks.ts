import { and, eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "../../db/helpers.js";
import type { Database } from "../../db/index.js";
import { codingTasks } from "./store/schema.js";

const PresentRowsSchema = executeRowsSchema(z.object({ present: z.boolean() }));

/**
 * The table this release's first migration creates. The previous release has
 * none, and every later migration of this release follows it, so its
 * presence means this release has migrated the database.
 */
const THIS_RELEASE_FIRST_TABLE = "owed_events";

async function tableExists(db: Database, table: string): Promise<boolean> {
  const [row] = PresentRowsSchema.parse(
    await db.execute(sql`SELECT to_regclass(${table}::text) IS NOT NULL AS present`),
  );
  return row?.present ?? false;
}

/**
 * Refuse a database holding an unfinished coding task on the `git-remote`
 * transport, which only the removed Daytona backend ran (design/sandbox.md →
 * Operator upgrade). Runs under the bootstrap lock ahead of migrations, and
 * guards only a database this release hasn't migrated, the one the previous
 * release can start on again: it passes when `coding_tasks` doesn't exist,
 * and once {@link THIS_RELEASE_FIRST_TABLE} does. A task assigned `git-remote` after that is a residual of
 * design/sandbox.md → Failure modes, which the operator can cancel on this
 * release.
 *
 * The query reads only `status` and the assignment's `type`, against the
 * schema of whichever release last migrated the database, and names the
 * terminal statuses itself, so it binds no enum value a later migration adds.
 */
export async function checkNoUnfinishedGitRemoteTasks(db: Database): Promise<void> {
  if (!(await tableExists(db, "coding_tasks"))) return;
  if (await tableExists(db, THIS_RELEASE_FIRST_TABLE)) return;
  const unfinished = await db
    .select({ id: codingTasks.id })
    .from(codingTasks)
    .where(
      and(
        eq(sql<string>`${codingTasks.worktreeAssignment}->>'type'`, "git-remote"),
        notInArray(codingTasks.status, ["pr_open", "failed", "cancelled"]),
      ),
    )
    .orderBy(codingTasks.id);
  if (unfinished.length === 0) return;
  throw new Error(
    `${unfinished.length} unfinished coding task(s) run on the git-remote transport, which ` +
      `this release can't run: ${unfinished.map(({ id }) => id).join(", ")}. Start the ` +
      "previous release and finish each, or cancel it with `cogmo coding cancel <task-id>`, " +
      "then start this one (deploy.md → Upgrading from Daytona).",
  );
}
