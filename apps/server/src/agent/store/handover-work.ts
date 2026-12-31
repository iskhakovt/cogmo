import { and, asc, eq, exists, inArray, isNotNull, lt } from "drizzle-orm";
import type { Transaction } from "../../db/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import {
  type CooldownState,
  conversations,
  scheduledTasks,
  scheduleFires,
  turns,
} from "./schema.js";
import type { ReconcileTurnRow } from "./turn-reconcile.js";
import { HELD } from "./turns.js";

/** The handover's `created_at`: a re-arm reads the rows created before it. */
export interface CreatedBefore {
  createdBefore: Date;
}

/** What a handover's steps re-arm from the agent's rows (design/orchestration-temporal.md → Cutover). */
export interface HandoverWorkStore {
  /** The chat turns that hold their conversation (`open` or `paused`), oldest first. */
  listHeldChatTurns(
    tx: Transaction,
    bound: CreatedBefore,
  ): Promise<ReadonlyArray<ReconcileTurnRow>>;

  /** The turns whose settlement wake is `owed` or `redriven`, oldest first. */
  listUnconsumedSettlements(
    tx: Transaction,
    bound: CreatedBefore,
  ): Promise<ReadonlyArray<{ turnId: string; conversationId: string }>>;

  /** The conversations with a cooldown and a waiting row: a `pending` or `claimed` chat inbound. */
  listWaitingCooldowns(
    tx: Transaction,
    bound: CreatedBefore,
  ): Promise<ReadonlyArray<{ conversationId: string; cooldown: CooldownState }>>;

  /** The scheduled fires still `owed`, oldest first. */
  listOwedFires(
    tx: Transaction,
    bound: CreatedBefore,
  ): Promise<ReadonlyArray<{ taskId: string; scheduledFor: Date }>>;
}

export class DrizzleHandoverWorkStore implements HandoverWorkStore {
  async listHeldChatTurns(
    tx: Transaction,
    { createdBefore }: CreatedBefore,
  ): Promise<ReadonlyArray<ReconcileTurnRow>> {
    return tx
      .select({
        turnId: turns.id,
        conversationId: turns.conversationId,
        executionKey: turns.executionKey,
        createdAt: turns.createdAt,
      })
      .from(turns)
      .where(
        and(
          inArray(turns.status, [...HELD]),
          inArray(turns.batchSource, ["user", "scheduled"]),
          lt(turns.createdAt, createdBefore),
        ),
      )
      .orderBy(asc(turns.id));
  }

  async listUnconsumedSettlements(
    tx: Transaction,
    { createdBefore }: CreatedBefore,
  ): Promise<ReadonlyArray<{ turnId: string; conversationId: string }>> {
    return tx
      .select({ turnId: turns.id, conversationId: turns.conversationId })
      .from(turns)
      .where(
        and(
          inArray(turns.settlementWake, ["owed", "redriven"]),
          lt(turns.createdAt, createdBefore),
        ),
      )
      .orderBy(asc(turns.id));
  }

  async listWaitingCooldowns(
    tx: Transaction,
    { createdBefore }: CreatedBefore,
  ): Promise<ReadonlyArray<{ conversationId: string; cooldown: CooldownState }>> {
    const rows = await tx
      .select({ conversationId: conversations.id, cooldown: conversations.cooldownState })
      .from(conversations)
      .where(
        and(
          isNotNull(conversations.cooldownState),
          exists(
            tx
              .select({ id: inboundMessages.id })
              .from(inboundMessages)
              .where(
                and(
                  eq(inboundMessages.conversationId, conversations.id),
                  inArray(inboundMessages.batchStatus, ["pending", "claimed"]),
                  lt(inboundMessages.createdAt, createdBefore),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(conversations.id));
    return rows.flatMap(({ conversationId, cooldown }) =>
      cooldown === null ? [] : [{ conversationId, cooldown }],
    );
  }

  async listOwedFires(
    tx: Transaction,
    { createdBefore }: CreatedBefore,
  ): Promise<ReadonlyArray<{ taskId: string; scheduledFor: Date }>> {
    return tx
      .select({ taskId: scheduledTasks.id, scheduledFor: scheduleFires.scheduledFor })
      .from(scheduleFires)
      .innerJoin(scheduledTasks, eq(scheduledTasks.scheduleId, scheduleFires.scheduleId))
      .where(and(eq(scheduleFires.status, "owed"), lt(scheduleFires.createdAt, createdBefore)))
      .orderBy(asc(scheduleFires.createdAt), asc(scheduleFires.id));
  }
}
