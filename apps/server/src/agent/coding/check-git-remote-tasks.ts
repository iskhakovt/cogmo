import { and, eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../db/index.js";
import { codingTasks } from "./store/schema.js";

/**
 * `db.execute(SELECT ...)`'s result: postgres-js returns the rows as an
 * array, PGlite as `{ rows: [...] }`.
 */
const PresentRowsSchema = z.union([
  z.array(z.object({ present: z.boolean() })),
  z
    .object({ rows: z.array(z.object({ present: z.boolean() })) })
    .transform((result) => result.rows),
]);

/**
 * Refuse a database holding an unfinished coding task on the `git-remote`
 * transport, which only the removed Daytona backend ran (design/sandbox.md →
 * Operator upgrade). Runs under the bootstrap lock ahead of migrations, so a
 * refused start leaves the schema as the previous release wrote it, and that
 * release finishes or cancels the tasks. Passes when `coding_tasks` doesn't
 * exist yet.
 *
 * The query reads only `status` and the assignment's `type`, against the
 * schema of whichever release last migrated the database: it names the
 * terminal statuses itself, so it binds no enum value a later migration adds.
 */
export async function checkNoUnfinishedGitRemoteTasks(db: Database): Promise<void> {
  const [table] = PresentRowsSchema.parse(
    await db.execute(sql`SELECT to_regclass('coding_tasks') IS NOT NULL AS present`),
  );
  if (!table?.present) return;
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
      "then start this one (deploy.md → upgrade notes).",
  );
}
