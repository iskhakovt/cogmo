import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import * as R from "remeda";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { originColumns, originFrom } from "./memory-origin.js";
import { messages, turnOrigins, turns } from "./schema.js";

/** The `turn_origins` rows: whose words each turn holds. */
export interface TurnOriginStore {
  /**
   * Record whose words a turn holds as its user row is written, once however
   * often it is asked. A turn that records two different ones has no one origin,
   * nor has one on the cursor of a message written before origins were recorded:
   * nothing says under which class that was, so it records `unknown` beside.
   */
  recordTurnOrigin(tx: Transaction, turnId: string, origin: MemoryOrigin): Promise<void>;

  /** Record the origin a turn is prepared under, its user row counted among such messages. */
  confirmTurnOrigin(tx: Transaction, turnId: string, origin: MemoryOrigin): Promise<void>;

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
  async recordTurnOrigin(tx: Transaction, turnId: string, origin: MemoryOrigin): Promise<void> {
    const turn = await cursorsOf(tx, turnId);
    await insertOrigins(tx, turn, origin, await unrecordedCursors(tx, turn, turn.userMessageId));
  }

  async confirmTurnOrigin(tx: Transaction, turnId: string, origin: MemoryOrigin): Promise<void> {
    const turn = await cursorsOf(tx, turnId);
    await insertOrigins(tx, turn, origin, await unrecordedCursors(tx, turn, null));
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

interface TurnCursors {
  conversationId: string;
  userMessageId: string;
  userRow: string;
  /** The reply's: later than the user row's when the turn's last inbound was deleted first. */
  reply: string;
}

async function cursorsOf(tx: Transaction, turnId: string): Promise<TurnCursors> {
  const { inboundIds, ...turn } = single(
    await tx
      .select({
        conversationId: messages.conversationId,
        userMessageId: messages.id,
        userRow: messages.lastInboundMessageId,
        inboundIds: turns.inboundIds,
      })
      .from(turns)
      .innerJoin(messages, eq(messages.id, turns.userMessageId))
      .where(eq(turns.id, turnId)),
  );
  return { ...turn, reply: inboundIds.at(-1) ?? turn.userRow };
}

/** The turn's cursors that hold a message but no origin, the row `written` just now aside. */
async function unrecordedCursors(
  tx: Transaction,
  { conversationId, userRow, reply }: TurnCursors,
  written: string | null,
): Promise<ReadonlyArray<string>> {
  const rows = await tx
    .selectDistinct({ cursor: messages.lastInboundMessageId })
    .from(messages)
    .leftJoin(
      turnOrigins,
      and(
        eq(turnOrigins.conversationId, messages.conversationId),
        eq(turnOrigins.turnCursor, messages.lastInboundMessageId),
      ),
    )
    .where(
      and(
        eq(messages.conversationId, conversationId),
        inArray(messages.lastInboundMessageId, [userRow, reply]),
        isNull(turnOrigins.id),
        written === null ? undefined : ne(messages.id, written),
      ),
    );
  return rows.map((r) => r.cursor);
}

async function insertOrigins(
  tx: Transaction,
  { conversationId, userRow, reply }: TurnCursors,
  origin: MemoryOrigin,
  unrecorded: ReadonlyArray<string>,
): Promise<void> {
  await tx
    .insert(turnOrigins)
    .values(
      R.uniqueWith(
        [
          ...[userRow, reply].map((turnCursor) => ({ turnCursor, origin })),
          ...unrecorded.map((turnCursor) => ({ turnCursor, origin: { kind: "unknown" } as const })),
        ],
        R.isDeepEqual,
      ).map((row) => ({ conversationId, ...row, ...originColumns(row.origin) })),
    )
    .onConflictDoUpdate({
      target: [
        turnOrigins.conversationId,
        turnOrigins.turnCursor,
        turnOrigins.origin,
        turnOrigins.profileClass,
      ],
      // A no-op SET: the row is there already.
      set: { turnCursor: sql`excluded.turn_cursor` },
    });
}
