import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import * as R from "remeda";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type MemoryOrigin, originFrom } from "../memory-tags.js";
import type { SkillResult } from "../turn-context.js";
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

/** A notice about to be sent into a conversation. */
export interface SendingNotice {
  status: "sending";
  conversationId: string;
  text: string;
  /** What the agent is told it is about, and the profile it was made for; null where no agent is told. */
  about: { subject: string; profileId: string } | null;
}

/** What a notice starts as. */
export type NewNotice = SendingNotice | { status: "skipped"; reason: SkippedReason };

/** A result no turn has shown, whose words it holds, and the profile it was made for. */
export interface UnshownSkillResult {
  id: string;
  origin: MemoryOrigin;
  profile: Pick<Profile, "id" | "private">;
}

/** The texts Cogmo itself puts into chats (design/transport/notices.md). */
export interface NoticeStore {
  findNotice(tx: Transaction, key: string): Promise<NoticeRow | undefined>;

  /**
   * Insert a notice under its key. A caller has read that there is none; one
   * committed since raises `40001`, and the retry reads it. A placed one
   * records the class its profile has now.
   */
  insertNotice(tx: Transaction, identity: NoticeIdentity, notice: NewNotice): Promise<NoticeRow>;

  /** `sending` → its outcome. Returns the row as it stands: an outcome it had stays. */
  settleNotice(tx: Transaction, id: string, outcome: NoticeOutcome): Promise<NoticeRow>;

  /** Every `sending` notice → `outcome_lost`; returns how many there were. */
  settleLostNotices(tx: Transaction): Promise<number>;

  /**
   * The scheduled skills' results in the conversation that no turn has shown,
   * or that the turn of user row `turnRowId` has, oldest first: who may be told
   * is the caller's to decide. One still being sent waits for a later turn,
   * which knows how the send ended.
   */
  listUnshownSkillResults(
    tx: Transaction,
    params: { conversationId: string; turnRowId: string },
  ): Promise<ReadonlyArray<UnshownSkillResult>>;

  /** These results, oldest first. */
  getSkillResults(tx: Transaction, ids: ReadonlyArray<string>): Promise<ReadonlyArray<SkillResult>>;

  /**
   * Record that the turn of user row `messageId` shows or counts these
   * results; one another turn has stays its.
   */
  markSkillResultsShown(
    tx: Transaction,
    params: { messageId: string; ids: ReadonlyArray<string> },
  ): Promise<void>;

  /** Every scheduled skill's result in the conversation, oldest first. */
  listSkillResults(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Pick<SkillResult, "id" | "skillName" | "text">>>;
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
    const { about, ...row } = notice.status === "sending" ? notice : { ...notice, about: null };
    const origin =
      notice.status === "sending" && about !== null
        ? await writtenOrigin(tx, {
            conversationId: notice.conversationId,
            profileId: about.profileId,
          })
        : null;
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    return single(
      await tx
        .insert(notices)
        .values({ ...identity, ...row, ...about, origin })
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

  async listUnshownSkillResults(
    tx: Transaction,
    { conversationId, turnRowId }: { conversationId: string; turnRowId: string },
  ): Promise<ReadonlyArray<UnshownSkillResult>> {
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
          eq(notices.kind, "skill_result"),
          inArray(notices.status, ["sent", "failed"]),
          or(isNull(notices.shownMessageId), eq(notices.shownMessageId, turnRowId)),
        ),
      )
      .orderBy(asc(notices.id));
    return rows.map((row) => ({ ...row, origin: originFrom(row.origin) }));
  }

  async getSkillResults(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<SkillResult>> {
    const rows = await tx
      .select()
      .from(notices)
      .where(inArray(notices.id, [...ids]))
      .orderBy(asc(notices.id));
    return rows.map((row) => ({
      ...placedResult(row),
      delivered: row.status === "sent",
      createdAt: row.createdAt,
    }));
  }

  async markSkillResultsShown(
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
            inArray(notices.status, ["sent", "failed"]),
            isNull(notices.shownMessageId),
          ),
        );
    }
  }

  async listSkillResults(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Pick<SkillResult, "id" | "skillName" | "text">>> {
    const rows = await tx
      .select()
      .from(notices)
      .where(and(eq(notices.conversationId, conversationId), eq(notices.kind, "skill_result")))
      .orderBy(asc(notices.id));
    return rows.map(placedResult);
  }
}

/** A result that is in a conversation: it has its text and its skill's name. */
function placedResult({
  id,
  subject,
  text,
}: NoticeRow): Pick<SkillResult, "id" | "skillName" | "text"> {
  if (subject === null || text === null)
    throw new Error(`notice ${id} is placed with no text or subject`);
  return { id, skillName: subject, text };
}
