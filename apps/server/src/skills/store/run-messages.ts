import { and, eq } from "drizzle-orm";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import {
  type skillRunMessageReason,
  type skillRunMessageStatus,
  skillRunMessages,
} from "./schema.js";

export type SkillRunMessageStatus = (typeof skillRunMessageStatus.enumValues)[number];
export type SkillRunMessageReason = (typeof skillRunMessageReason.enumValues)[number];
export type SkillRunMessageRow = typeof skillRunMessages.$inferSelect;

/** How a message that was never placed ends. */
export type SkippedReason = Extract<SkillRunMessageReason, "no_reachable_channel" | "not_placed">;

/** How a placed message ends. */
export type SkillRunMessageOutcome =
  { status: "sent" } | { status: "failed"; reason: Exclude<SkillRunMessageReason, SkippedReason> };

/** What a run's message starts as. */
export type NewSkillRunMessage =
  | { status: "sending"; conversationId: string; text: string }
  | { status: "skipped"; reason: SkippedReason };

export type SkillRunMessageTransition =
  | { kind: "transitioned" }
  | { kind: "stale"; status: SkillRunMessageStatus }
  | { kind: "not_found" };

/** The message of each scheduled run that had a result (design/skills.md → Scheduled results). */
export interface SkillRunMessageStore {
  findByRun(tx: Transaction, runId: string): Promise<SkillRunMessageRow | undefined>;
  /**
   * Insert the run's message, keyed on the run. A caller has read that the run
   * has none; one committed since raises `40001`, and the retry reads it.
   */
  insert(tx: Transaction, runId: string, message: NewSkillRunMessage): Promise<SkillRunMessageRow>;
  /** `sending` → its outcome. */
  settle(
    tx: Transaction,
    runId: string,
    outcome: SkillRunMessageOutcome,
  ): Promise<SkillRunMessageTransition>;
}

export class DrizzleSkillRunMessageStore implements SkillRunMessageStore {
  async findByRun(tx: Transaction, runId: string): Promise<SkillRunMessageRow | undefined> {
    const [row] = await tx.select().from(skillRunMessages).where(eq(skillRunMessages.runId, runId));
    return row;
  }

  async insert(
    tx: Transaction,
    runId: string,
    message: NewSkillRunMessage,
  ): Promise<SkillRunMessageRow> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    return single(
      await tx
        .insert(skillRunMessages)
        .values({ runId, ...message })
        .onConflictDoUpdate({ target: skillRunMessages.runId, set: { runId } })
        .returning(),
    );
  }

  async settle(
    tx: Transaction,
    runId: string,
    outcome: SkillRunMessageOutcome,
  ): Promise<SkillRunMessageTransition> {
    const reason = match(outcome)
      .with({ status: "sent" }, () => null)
      .with({ status: "failed" }, (failed) => failed.reason)
      .exhaustive();
    const updated = await tx
      .update(skillRunMessages)
      .set({ status: outcome.status, reason })
      .where(and(eq(skillRunMessages.runId, runId), eq(skillRunMessages.status, "sending")))
      .returning({ id: skillRunMessages.id });
    if (updated.length > 0) return { kind: "transitioned" };
    const current = await this.findByRun(tx, runId);
    return current === undefined
      ? { kind: "not_found" }
      : { kind: "stale", status: current.status };
  }
}
