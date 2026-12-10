import { and, eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "../../db/helpers.js";
import type { Database } from "../../db/index.js";
import { orchestrationCutovers } from "../store/schema.js";
import { codingTasks } from "./store/schema.js";

const PresentRowsSchema = executeRowsSchema(z.object({ present: z.boolean() }));

async function tableExists(db: Database, table: string): Promise<boolean> {
  const [row] = PresentRowsSchema.parse(
    await db.execute(sql`SELECT to_regclass(${table}::text) IS NOT NULL AS present`),
  );
  return row?.present ?? false;
}

/**
 * Refuse a database holding an unfinished coding task on the `git-remote`
 * transport, which only the removed Daytona backend ran (design/sandbox.md →
 * Operator upgrade). Runs under the bootstrap lock ahead of migrations, so a
 * refused start leaves the schema as the previous release wrote it, and that
 * release finishes or cancels the tasks. Passes when `coding_tasks` doesn't
 * exist yet, and once the `inngest_to_temporal` cutover is `done`: the
 * handover it guards is over, and a task assigned `git-remote` after it is
 * failed by the lane or cancelled by the operator on this release.
 *
 * The queries read only the columns they test, against the schema of
 * whichever release last migrated the database: they bind only enum values
 * every release with the table has, and the `coding_tasks` query names the
 * terminal statuses itself, so neither depends on a value a later migration
 * adds.
 */
export async function checkNoUnfinishedGitRemoteTasks(db: Database): Promise<void> {
  if (!(await tableExists(db, "coding_tasks"))) return;
  if (await tableExists(db, "orchestration_cutovers")) {
    const done = await db
      .select({ id: orchestrationCutovers.id })
      .from(orchestrationCutovers)
      .where(
        and(
          eq(orchestrationCutovers.kind, "inngest_to_temporal"),
          eq(orchestrationCutovers.status, "done"),
        ),
      );
    if (done.length > 0) return;
  }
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
