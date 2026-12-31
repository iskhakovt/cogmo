import { and, eq, inArray } from "drizzle-orm";
import * as R from "remeda";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { originColumns, originFrom } from "./memory-origin.js";
import { messages, turnOrigins } from "./schema.js";

/** The `turn_origins` rows: whose words each turn holds. */
export interface TurnOriginStore {
  /**
   * Record an origin of the turn whose user row this is, once however often it
   * is asked. A turn that records two different ones has no one origin.
   */
  recordTurnOrigin(tx: Transaction, userMessageId: string, origin: MemoryOrigin): Promise<void>;

  /** Each cursor's origin; `unknown` for one with no row, or with several. */
  getTurnOrigins(
    tx: Transaction,
    conversationId: string,
    cursors: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, MemoryOrigin>>;

  /** The origin of the turn whose user row this is, as `getTurnOrigins` reads it. */
  getTurnOriginByMessage(tx: Transaction, userMessageId: string): Promise<MemoryOrigin>;
}

export class DrizzleTurnOriginStore implements TurnOriginStore {
  async recordTurnOrigin(
    tx: Transaction,
    userMessageId: string,
    origin: MemoryOrigin,
  ): Promise<void> {
    const turn = single(
      await tx
        .select({
          conversationId: messages.conversationId,
          turnCursor: messages.lastInboundMessageId,
        })
        .from(messages)
        .where(eq(messages.id, userMessageId)),
    );
    await tx
      .insert(turnOrigins)
      .values({ ...turn, ...originColumns(origin) })
      .onConflictDoUpdate({
        target: [
          turnOrigins.conversationId,
          turnOrigins.turnCursor,
          turnOrigins.origin,
          turnOrigins.profileClass,
        ],
        // A no-op SET: the row is there already.
        set: { turnCursor: turn.turnCursor },
      });
  }

  async getTurnOrigins(
    tx: Transaction,
    conversationId: string,
    cursors: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, MemoryOrigin>> {
    const rows =
      cursors.length === 0
        ? []
        : await tx
            .select()
            .from(turnOrigins)
            .where(
              and(
                eq(turnOrigins.conversationId, conversationId),
                inArray(turnOrigins.turnCursor, [...cursors]),
              ),
            );
    const byCursor = R.groupBy(rows, (r) => r.turnCursor);
    return new Map(cursors.map((cursor) => [cursor, onlyOrigin(byCursor[cursor] ?? [])]));
  }

  async getTurnOriginByMessage(tx: Transaction, userMessageId: string): Promise<MemoryOrigin> {
    const rows = await tx
      .select({ origin: turnOrigins.origin, profileClass: turnOrigins.profileClass })
      .from(messages)
      .innerJoin(
        turnOrigins,
        and(
          eq(turnOrigins.conversationId, messages.conversationId),
          eq(turnOrigins.turnCursor, messages.lastInboundMessageId),
        ),
      )
      .where(eq(messages.id, userMessageId));
    return onlyOrigin(rows);
  }
}

function onlyOrigin(
  rows: ReadonlyArray<Pick<typeof turnOrigins.$inferSelect, "origin" | "profileClass">>,
): MemoryOrigin {
  const [only, ...others] = rows;
  return only === undefined || others.length > 0 ? { kind: "unknown" } : originFrom(only);
}
