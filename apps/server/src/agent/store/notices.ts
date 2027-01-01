import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type MemoryOrigin, originFrom, recordedOrigin } from "../memory-tags.js";
import type { ToldNotice } from "../turn-context.js";
import type { Profile } from "./profiles.js";
import {
  type noticeKind,
  type noticeReason,
  type noticeStatus,
  notices,
  profiles,
} from "./schema.js";
import { writtenOrigin } from "./written-origin.js";

export type NoticeKind = (typeof noticeKind.enumValues)[number];
export type NoticeStatus = (typeof noticeStatus.enumValues)[number];
export type NoticeReason = (typeof noticeReason.enumValues)[number];
export type NoticeRow = typeof notices.$inferSelect;

/** How a notice that was never placed ends. */
export type SkippedReason = Extract<NoticeReason, "no_reachable_channel" | "not_placed">;

/** How a placed notice ends. */
export type NoticeOutcome =
  { status: "sent" } | { status: "failed"; reason: Exclude<NoticeReason, SkippedReason> };

/** What a notice is, and the one thing it is of. */
export interface NoticeIdentity {
  kind: NoticeKind;
  key: string;
}

/** The kinds the agent is told of. */
export type ToldKind = Extract<NoticeKind, "skill_result" | "coding_failure">;

/** What the agent is told a notice is about, and who may be told. */
export interface NoticeAbout {
  subject: string;
  /** The profile it was made for. */
  profileId: string;
  /** Whose words it holds; absent for those of the class the profile has as it is written. */
  origin?: MemoryOrigin;
}

/** A notice about to be sent into a conversation. */
export interface SendingNotice {
  status: "sending";
  conversationId: string;
  text: string;
  /** Null where no agent is told. */
  about: NoticeAbout | null;
}

/** A notice for the agent alone, which no chat is sent. */
export interface UnpostedNotice extends Omit<SendingNotice, "status" | "about"> {
  status: "unposted";
  about: NoticeAbout;
}

/** What a notice starts as. */
export type NewNotice =
  SendingNotice | UnpostedNotice | { status: "skipped"; reason: SkippedReason };

/** A notice no turn has shown, whose words it holds, and the profile it was made for. */
export interface UnshownNotice {
  id: string;
  origin: MemoryOrigin;
  profile: Pick<Profile, "id" | "private">;
}

/** A notice as the conversation's history shows it. */
export interface PlacedNotice {
  id: string;
  /** The skill a result is of; null for a pipeline gate's news, which names its pipeline itself. */
  skillName: string | null;
  text: string;
}

/** The statuses of a notice the agent can be told of: how it ended is known. */
const TOLD_STATUSES = ["sent", "failed", "unposted"] as const;

/** The texts Cogmo itself puts into chats (design/transport/notices.md). */
export interface NoticeStore {
  findNotice(tx: Transaction, key: string): Promise<NoticeRow | undefined>;

  /**
   * Insert a notice under its key, or return the one there. One committed
   * since the transaction began raises `40001`, and the retry reads it.
   */
  insertNotice(tx: Transaction, identity: NoticeIdentity, notice: NewNotice): Promise<NoticeRow>;

  /** `sending` → its outcome. Returns the row as it stands: an outcome it had stays. */
  settleNotice(tx: Transaction, id: string, outcome: NoticeOutcome): Promise<NoticeRow>;

  /** Every `sending` notice → `outcome_lost`; returns how many there were. */
  settleLostNotices(tx: Transaction): Promise<number>;

  /**
   * The notices of a kind in the conversation that no turn has shown,
   * or that the turn of user row `turnRowId` has, oldest first: who may be told
   * is the caller's to decide. One still being sent waits for a later turn,
   * which knows how the send ended.
   */
  listUnshownNotices(
    tx: Transaction,
    params: { conversationId: string; turnRowId: string; kind: ToldKind },
  ): Promise<ReadonlyArray<UnshownNotice>>;

  /** These notices, oldest first. */
  getToldNotices(tx: Transaction, ids: ReadonlyArray<string>): Promise<ReadonlyArray<ToldNotice>>;

  /**
   * Record that the turn of user row `messageId` shows or counts these
   * notices; one another turn has stays its.
   */
  markNoticesShown(
    tx: Transaction,
    params: { messageId: string; ids: ReadonlyArray<string> },
  ): Promise<void>;

  /**
   * Every scheduled skill's result and pipeline gate's news in the
   * conversation, oldest first, whether or not a chat took it.
   */
  listPlacedNotices(tx: Transaction, conversationId: string): Promise<ReadonlyArray<PlacedNotice>>;
}

export class DrizzleNoticeStore implements NoticeStore {
  async findNotice(tx: Transaction, key: string): Promise<NoticeRow | undefined> {
    const [row] = await tx.select().from(notices).where(eq(notices.key, key));
    return row;
  }

  async insertNotice(
    tx: Transaction,
    identity: NoticeIdentity,
    notice: NewNotice,
  ): Promise<NoticeRow> {
    const values = await match(notice)
      .with({ status: "skipped" }, async (skipped) => skipped)
      .with({ status: P.union("sending", "unposted") }, async ({ about, ...placed }) => {
        if (about === null) return placed;
        const { subject, profileId, origin } = about;
        const { conversationId } = placed;
        return {
          ...placed,
          subject,
          profileId,
          origin:
            origin === undefined
              ? await writtenOrigin(tx, { conversationId, profileId })
              : recordedOrigin(origin),
        };
      })
      .exhaustive();
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    return single(
      await tx
        .insert(notices)
        .values({ ...identity, ...values })
        .onConflictDoUpdate({ target: notices.key, set: { key: identity.key } })
        .returning(),
    );
  }

  async settleNotice(tx: Transaction, id: string, outcome: NoticeOutcome): Promise<NoticeRow> {
    const reason = match(outcome)
      .with({ status: "sent" }, () => null)
      .with({ status: "failed" }, (failed) => failed.reason)
      .exhaustive();
    const [updated] = await tx
      .update(notices)
      .set({ status: outcome.status, reason })
      .where(and(eq(notices.id, id), eq(notices.status, "sending")))
      .returning();
    return updated ?? single(await tx.select().from(notices).where(eq(notices.id, id)));
  }

  async settleLostNotices(tx: Transaction): Promise<number> {
    const lost = await tx
      .update(notices)
      .set({ status: "failed", reason: "outcome_lost" })
      .where(eq(notices.status, "sending"))
      .returning({ id: notices.id });
    return lost.length;
  }

  async listUnshownNotices(
    tx: Transaction,
    params: { conversationId: string; turnRowId: string; kind: ToldKind },
  ): Promise<ReadonlyArray<UnshownNotice>> {
    const { conversationId, turnRowId, kind } = params;
    const rows = await tx
      .select({
        id: notices.id,
        origin: notices.origin,
        profile: { id: profiles.id, private: profiles.private },
      })
      .from(notices)
      .innerJoin(profiles, eq(profiles.id, notices.profileId))
      .where(
        and(
          eq(notices.conversationId, conversationId),
          eq(notices.kind, kind),
          inArray(notices.status, [...TOLD_STATUSES]),
          or(isNull(notices.shownMessageId), eq(notices.shownMessageId, turnRowId)),
        ),
      )
      .orderBy(asc(notices.id));
    return rows.map((row) => ({ ...row, origin: originFrom(row.origin) }));
  }

  async getToldNotices(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<ToldNotice>> {
    const rows = await tx
      .select()
      .from(notices)
      .where(inArray(notices.id, [...ids]))
      .orderBy(asc(notices.id));
    return rows.map((row) => {
      const status = TOLD_STATUSES.find((told) => told === row.status);
      if (status === undefined) throw new Error(`notice ${row.id} is ${row.status}, not told yet`);
      return { ...placed(row), status, createdAt: row.createdAt };
    });
  }

  async markNoticesShown(
    tx: Transaction,
    { messageId, ids }: { messageId: string; ids: ReadonlyArray<string> },
  ): Promise<void> {
    // A statement takes at most 65,535 parameters, and nothing bounds the backlog.
    for (const batch of R.chunk(ids, 10_000)) {
      await tx
        .update(notices)
        .set({ shownMessageId: messageId })
        .where(
          and(
            inArray(notices.id, batch),
            inArray(notices.status, [...TOLD_STATUSES]),
            isNull(notices.shownMessageId),
          ),
        );
    }
  }

  async listPlacedNotices(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<PlacedNotice>> {
    const rows = await tx
      .select()
      .from(notices)
      .where(
        and(
          eq(notices.conversationId, conversationId),
          inArray(notices.kind, ["skill_result", "pipeline_gate"]),
        ),
      )
      .orderBy(asc(notices.id));
    return rows.map(({ id, subject, text }) => {
      if (text === null) throw new Error(`notice ${id} is placed with no text`);
      return { id, skillName: subject, text };
    });
  }
}

/** A notice the agent is told of: it has its text and what it is about. */
function placed({ id, subject, text }: NoticeRow): Pick<ToldNotice, "id" | "subject" | "text"> {
  if (subject === null || text === null)
    throw new Error(`notice ${id} is placed with no text or subject`);
  return { id, subject, text };
}
