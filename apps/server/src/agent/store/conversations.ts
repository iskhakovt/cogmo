import { and, count, desc, eq, sql } from "drizzle-orm";
import type { Result } from "neverthrow";
import * as R from "remeda";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { skillRunMessages, skillRuns, skills } from "../../skills/store/schema.js";
import { truncate } from "../../util/string.js";
import { previewInboundText } from "../conversation/inbound-content.js";
import { type AliasTaken, inSavepoint, uniqueViolationAs } from "./errors.js";
import type { VoiceMode } from "./profiles.js";
import { type CooldownState, conversations, messages, profiles, users } from "./schema.js";

export interface ConversationSummary {
  id: string;
  profileName: string;
  alias: string | null;
  lastMessagePreview: string;
  lastMessageAt: Date;
}

/**
 * The `conversations` row: who a conversation belongs to, the profile it runs,
 * its cooldown and voice override, and the name the user calls it by. The messages it holds are `TranscriptStore`'s.
 */
export interface ConversationStore {
  /** Create a new conversation. */
  createConversation(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string;
      isPrivate: boolean;
    },
  ): Promise<{ id: string }>;

  /** Load a conversation by ID. */
  getConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<
    | {
        id: string;
        userId: string;
        profileId: string;
        isPrivate: boolean;
        /** Auto-repair cooldown blob; null = CLOSED (normal operation). */
        cooldownState: CooldownState | null;
        /** Per-conversation voice mode override; null = follow profile default. */
        voiceMode: VoiceMode | null;
      }
    | undefined
  >;

  /**
   * Write the auto-repair cooldown blob. Called by Fail
   * (`agent/turn/fail-turn.ts`) when it fails a turn: the caller computes
   * the next blob from the prior one via `nextCooldownState` and passes it
   * here. The store is unaware of the curve; it just persists the row.
   */
  writeCooldownState(tx: Transaction, conversationId: string, state: CooldownState): Promise<void>;

  /**
   * The cooldown blob and the database's `now()`, read in one statement;
   * undefined when the conversation doesn't exist.
   */
  readCooldownAt(
    tx: Transaction,
    conversationId: string,
  ): Promise<{ cooldownState: CooldownState | null; now: Date } | undefined>;

  /**
   * Clear the auto-repair cooldown blob to `NULL`. Called on the first
   * successful turn past the cooldown threshold (half-open success), by
   * `/repair`, and by `/model` / `/profile` switches. Idempotent — clearing
   * an already-clear row is a no-op write.
   */
  clearCooldown(tx: Transaction, conversationId: string): Promise<void>;

  /**
   * Set or clear the per-conversation voice mode override. `null` clears
   * the override (the conversation falls back to the profile default).
   * Used by `Transport.conversations.setVoiceMode` (`/voice` command).
   */
  setConversationVoiceMode(
    tx: Transaction,
    conversationId: string,
    mode: VoiceMode | null,
  ): Promise<void>;

  // --- Conversation admin (Transport-facing) ---

  /** List private conversations owned by a user with last-message preview + alias + profile name. */
  listConversationsForUser(
    tx: Transaction,
    userId: string,
  ): Promise<ReadonlyArray<ConversationSummary>>;

  /** The user's newest private conversation, one with no message yet included. */
  findNewestPrivateConversation(
    tx: Transaction,
    userId: string,
  ): Promise<{ id: string; profileId: string; createdAt: Date } | undefined>;

  /**
   * Take the user's turn to open a private conversation, before
   * {@link createConversation} and any session lock: a write of the user's
   * row unchanged. Of two at once the second fails with `40001`, and so does a
   * {@link lockNewestConversation} over the same snapshot. The one opener that
   * doesn't is a first message at an address (`create-session.ts`).
   */
  claimNewestConversation(tx: Transaction, userId: string): Promise<void>;

  /**
   * Keep the user's newest private conversation the newest until this
   * transaction ends: a {@link claimNewestConversation} waits, and one
   * committed since the snapshot raises `40001`.
   */
  lockNewestConversation(tx: Transaction, userId: string): Promise<void>;

  /**
   * Keep the conversation as this transaction read it, its profile above all,
   * until it ends: a change waits, and one committed since raises `40001`.
   */
  lockConversation(tx: Transaction, conversationId: string): Promise<void>;

  /** Update a conversation's active profile. Takes effect on the next turn (current in-flight turn keeps its snapshot). */
  setConversationProfile(tx: Transaction, conversationId: string, profileId: string): Promise<void>;

  /** Set the alias of a conversation of the user's, or clear it with null. */
  setAlias(
    tx: Transaction,
    userId: string,
    conversationId: string,
    alias: string | null,
  ): Promise<Result<void, AliasTaken>>;

  /** Resolve an alias to a conversation ID for a user. Returns `undefined` if no match. */
  findConversationByAlias(
    tx: Transaction,
    userId: string,
    alias: string,
  ): Promise<{ conversationId: string } | undefined>;

  /**
   * Resolve a conversation's alias scoped to `userId` — the SQL filter
   * matches on `(userId, conversationId)`, so a conversation owned by a
   * different user returns `null` (no separate ownership check at the
   * call site needed). Also returns `null` when the conversation has no
   * alias set.
   */
  getAliasForConversation(
    tx: Transaction,
    userId: string,
    conversationId: string,
  ): Promise<string | undefined>;

  /**
   * Conversation lifecycle stats — `createdAt`, total `messageCount`, and the
   * timestamp of the most recent message (`lastMessageAt`, `null` when no
   * messages yet). Returned in one transaction. Used by `/status` to surface
   * conversation age and activity without forcing the caller to make three
   * separate round-trips.
   */
  getConversationStats(
    tx: Transaction,
    conversationId: string,
  ): Promise<{ createdAt: Date; messageCount: number; lastMessageAt: Date | null } | undefined>;
}

const PREVIEW_MAX_CHARS = 120;

function isTextBlock(b: unknown): b is { type: "text"; text: string } {
  return (
    typeof b === "object" &&
    b !== null &&
    "type" in b &&
    b.type === "text" &&
    "text" in b &&
    typeof b.text === "string"
  );
}

/** Extract a short preview string from a `messages.content` jsonb value. */
function previewFromContent(content: unknown): string {
  if (typeof content === "string") return truncate(previewInboundText(content), PREVIEW_MAX_CHARS);
  if (!Array.isArray(content)) return "";
  const block = R.find(content, isTextBlock);
  return block ? truncate(previewInboundText(block.text), PREVIEW_MAX_CHARS) : "";
}

export class DrizzleConversationStore implements ConversationStore {
  async createConversation(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string;
      isPrivate: boolean;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx.insert(conversations).values(params).returning({ id: conversations.id }),
    );
  }

  async getConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<
    | {
        id: string;
        userId: string;
        profileId: string;
        isPrivate: boolean;
        cooldownState: CooldownState | null;
        voiceMode: VoiceMode | null;
      }
    | undefined
  > {
    const rows = await tx
      .select({
        id: conversations.id,
        userId: conversations.userId,
        profileId: conversations.profileId,
        isPrivate: conversations.isPrivate,
        cooldownState: conversations.cooldownState,
        voiceMode: conversations.voiceMode,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    return rows[0];
  }

  async writeCooldownState(
    tx: Transaction,
    conversationId: string,
    state: CooldownState,
  ): Promise<void> {
    await tx
      .update(conversations)
      .set({ cooldownState: state })
      .where(eq(conversations.id, conversationId));
  }

  async readCooldownAt(
    tx: Transaction,
    conversationId: string,
  ): Promise<{ cooldownState: CooldownState | null; now: Date } | undefined> {
    const rows = await tx
      .select({
        cooldownState: conversations.cooldownState,
        now: sql<Date>`now()`.mapWith(conversations.createdAt),
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    return rows[0];
  }

  async clearCooldown(tx: Transaction, conversationId: string): Promise<void> {
    await tx
      .update(conversations)
      .set({ cooldownState: null })
      .where(eq(conversations.id, conversationId));
  }

  async setConversationVoiceMode(
    tx: Transaction,
    conversationId: string,
    mode: VoiceMode | null,
  ): Promise<void> {
    await tx
      .update(conversations)
      .set({ voiceMode: mode })
      .where(eq(conversations.id, conversationId));
  }

  // --- Conversation admin ---

  async listConversationsForUser(
    tx: Transaction,
    userId: string,
  ): Promise<ReadonlyArray<ConversationSummary>> {
    // One round-trip: pull every private conversation for the user with its profile name and
    // (optional) alias. Last-message preview is a correlated subquery — we want the latest row
    // regardless of role so /sessions shows the most recent activity.
    const rows = await tx
      .select({
        id: conversations.id,
        profileName: profiles.name,
        alias: conversations.alias,
        content: sql<unknown>`(
          SELECT ${messages.content}
          FROM ${messages}
          WHERE ${messages.conversationId} = ${conversations.id}
          ORDER BY ${messages.id} DESC
          LIMIT 1
        )`,
        lastMessageAt: sql<string | Date | null>`(
          SELECT ${messages.createdAt}
          FROM ${messages}
          WHERE ${messages.conversationId} = ${conversations.id}
          ORDER BY ${messages.id} DESC
          LIMIT 1
        )`,
      })
      .from(conversations)
      .innerJoin(profiles, eq(profiles.id, conversations.profileId))
      .where(and(eq(conversations.userId, userId), eq(conversations.isPrivate, true)))
      .orderBy(desc(conversations.id));

    // The newest scheduled skill's result in each, which the user reads as a message.
    // Its preview is the skill's name: the text is from outside, and the list is every profile's.
    const results = await tx
      .selectDistinctOn([skillRunMessages.conversationId], {
        conversationId: skillRunMessages.conversationId,
        skillName: skills.name,
        createdAt: skillRunMessages.createdAt,
      })
      .from(skillRunMessages)
      .innerJoin(skillRuns, eq(skillRuns.id, skillRunMessages.runId))
      .innerJoin(skills, eq(skills.id, skillRuns.skillId))
      .innerJoin(conversations, eq(conversations.id, skillRunMessages.conversationId))
      .where(and(eq(conversations.userId, userId), eq(conversations.isPrivate, true)))
      .orderBy(skillRunMessages.conversationId, desc(skillRunMessages.id));
    const resultOf = new Map(results.map((result) => [result.conversationId, result]));

    return rows.flatMap((r) => {
      // Correlated subquery loses the Drizzle column type mapper — driver returns either
      // a Date (postgres-js) or an ISO string (PGlite); normalize.
      const messageAt = r.lastMessageAt === null ? null : new Date(r.lastMessageAt);
      const result = resultOf.get(r.id);
      const summary = { id: r.id, profileName: r.profileName, alias: r.alias };
      if (result !== undefined && (messageAt === null || result.createdAt > messageAt)) {
        const lastMessagePreview = `⏰ ${result.skillName}`;
        return [{ ...summary, lastMessagePreview, lastMessageAt: result.createdAt }];
      }
      // Nothing to show in a conversation that holds neither.
      if (messageAt === null) return [];
      const lastMessagePreview = previewFromContent(r.content);
      return [{ ...summary, lastMessagePreview, lastMessageAt: messageAt }];
    });
  }

  async findNewestPrivateConversation(
    tx: Transaction,
    userId: string,
  ): Promise<{ id: string; profileId: string; createdAt: Date } | undefined> {
    const [newest] = await tx
      .select({
        id: conversations.id,
        profileId: conversations.profileId,
        createdAt: conversations.createdAt,
      })
      .from(conversations)
      .where(and(eq(conversations.userId, userId), eq(conversations.isPrivate, true)))
      .orderBy(desc(conversations.id))
      .limit(1);
    return newest;
  }

  async claimNewestConversation(tx: Transaction, userId: string): Promise<void> {
    await tx.update(users).set({ createdAt: users.createdAt }).where(eq(users.id, userId));
  }

  async lockNewestConversation(tx: Transaction, userId: string): Promise<void> {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("share");
  }

  async lockConversation(tx: Transaction, conversationId: string): Promise<void> {
    await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .for("share");
  }

  async setConversationProfile(
    tx: Transaction,
    conversationId: string,
    profileId: string,
  ): Promise<void> {
    await tx.update(conversations).set({ profileId }).where(eq(conversations.id, conversationId));
  }

  async setAlias(
    tx: Transaction,
    userId: string,
    conversationId: string,
    alias: string | null,
  ): Promise<Result<void, AliasTaken>> {
    // One rename per user at a time, taken before the conversation's row: the
    // index check then never waits for another rename while a turn waits for the row.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("no key update");
    return inSavepoint(tx, (sp) =>
      uniqueViolationAs(
        "uq_conversations_user_alias",
        { kind: "alias_taken" } as const,
        async () => {
          await sp
            .update(conversations)
            .set({ alias })
            .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)));
        },
      ),
    );
  }

  async findConversationByAlias(
    tx: Transaction,
    userId: string,
    alias: string,
  ): Promise<{ conversationId: string } | undefined> {
    const rows = await tx
      .select({ conversationId: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.userId, userId), eq(conversations.alias, alias)))
      .limit(1);
    return rows[0];
  }

  async getAliasForConversation(
    tx: Transaction,
    userId: string,
    conversationId: string,
  ): Promise<string | undefined> {
    const rows = await tx
      .select({ alias: conversations.alias })
      .from(conversations)
      .where(and(eq(conversations.userId, userId), eq(conversations.id, conversationId)))
      .limit(1);
    return rows[0]?.alias ?? undefined;
  }

  async getConversationStats(
    tx: Transaction,
    conversationId: string,
  ): Promise<{ createdAt: Date; messageCount: number; lastMessageAt: Date | null } | undefined> {
    const convRows = await tx
      .select({ createdAt: conversations.createdAt })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    const conv = convRows[0];
    if (!conv) return undefined;
    const [countRows, lastRows] = await Promise.all([
      tx
        .select({ value: count() })
        .from(messages)
        .where(eq(messages.conversationId, conversationId)),
      tx
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(desc(messages.id))
        .limit(1),
    ]);
    return {
      createdAt: conv.createdAt,
      messageCount: countRows[0]?.value ?? 0,
      lastMessageAt: lastRows[0]?.createdAt ?? null,
    };
  }
}
