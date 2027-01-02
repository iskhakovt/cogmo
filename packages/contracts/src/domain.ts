/**
 * Domain value-shapes + entity projections shared with the web client.
 * Mirrored from backend `z.infer` shapes (`apps/server/src/agent/store/schema/<aggregate>.ts`) and
 * store/service interfaces; parity is enforced at compile time by
 * `apps/server/src/test/contracts-parity.ts`.
 *
 * `Date` fields stay `Date` (not `string`): oRPC transports `Date` natively,
 * and mirroring the in-process shape keeps the parity guard exact.
 */
import type {
  AutoRecallMode,
  CodingAutoapproveMode,
  EvolutionTriggerValue,
  FollowUpKind,
  MemoryCompartment,
  MemoryTrust,
  ObserverPhase,
  ScheduleKind,
  VoiceMode,
} from "./enums.js";

export type ToolSet = string[];

export interface CooldownState {
  lastErroredAt: string;
  cooldownSeconds: number;
  consecutiveFailures: number;
  /** The key of the write that armed it; absent on a blob armed without one. */
  writeKey?: string | undefined;
  /** The keys of the writes it has absorbed since its last clear, newest first. */
  priorWriteKeys?: string[] | undefined;
}

export interface ProfileMemoryScope {
  compartments: MemoryCompartment[];
  trust: MemoryTrust[];
  // `?: T | undefined` (not `?: T`) to match Zod's `.optional()` inference
  // under exactOptionalPropertyTypes; the parity guard requires exact equality.
  profileClasses?: string[] | undefined;
}

export interface Profile {
  id: string;
  userId: string | null;
  name: string;
  basePrompt: string;
  model: string;
  summarizationModel: string | null;
  extractionModel: string | null;
  autoRecall: AutoRecallMode;
  voiceMode: VoiceMode;
  toolSet: ToolSet;
  memoryScope: ProfileMemoryScope | null;
  profileClass: string | null;
  streamChunkChars: number;
  streamEdits: boolean;
  codingAutoapproveMode: CodingAutoapproveMode;
  private: boolean;
}

export interface ProfileClass {
  id: string;
  userId: string;
  name: string;
  description: string;
  restricted: boolean;
  createdAt: Date;
}

export interface CustomCompartment {
  id: string;
  userId: string;
  name: string;
  description: string;
  createdAt: Date;
}

export interface ConversationSummary {
  id: string;
  profileName: string;
  alias: string | null;
  lastMessagePreview: string;
  lastMessageAt: Date;
}

/**
 * An attachment a history message carried: an image or a document by name,
 * or the placeholder arrival stored in place of one it couldn't keep.
 */
export type ChatHistoryAttachment =
  | { kind: "image"; name: string | null; mediaType: string }
  | { kind: "document"; name: string; mediaType: string }
  | { kind: "placeholder"; text: string };

/**
 * One past turn for the web chat history read. Lean by design: `text` is the
 * displayable prose of the message (concatenated text blocks). Tool-call cards
 * render live during streaming, and `toolUseIds` keeps each with its step;
 * reconstructing them from history is deferred to the reconnect-replay work,
 * which pairs tool_use/tool_result across messages.
 */
export interface ChatHistoryMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  attachments: readonly ChatHistoryAttachment[];
  /** On a user's row, the inbound messages (`emit`'s ids) its turn answers. */
  inboundIds?: readonly string[];
  /** On a turn's user row and reply rows, its stream key. */
  turn?: string;
  /** On a user's row, its turn still owes the reply. */
  running?: true;
  /**
   * On a turn's reply rows, the ids of the tool calls whose cards stand with
   * its text: its own, and those of the turn's textless rows after it, or
   * before it when it is the turn's first with text.
   */
  toolUseIds?: readonly string[];
}

export interface ScheduledTaskSummary {
  id: string;
  kind: ScheduleKind;
  cron: string | null;
  prompt: string;
  timezone: string;
  nextRunAt: Date;
  lastRunAt: Date | null;
  enabled: boolean;
}

export interface EvolutionEventPayload {
  corrections: {
    extracted: number;
    reinforced: number;
    contradictions: number;
    /** Rules still learning that a second contradiction, from another conversation, retired. */
    retired: number;
    /** Rules still learning whose count a first contradiction reset. */
    reset: number;
    promoted: number;
    outOfScopeReinforcementsSkipped: number;
    outOfScopeContradictionsSkipped: number;
    unknownRuleReinforcementsSkipped: number;
    consolidationNeeded: boolean;
  };
  consolidation: { mergedGroups: number; rulesRemoved: number } | null;
  /** `extracted`: facts retained. `skippedForUnseenRules`: turns held for a user's memory rule the profile can't see. */
  memories: { extracted: number; byNetwork: Record<string, number>; skippedForUnseenRules: number };
  /**
   * `withheld`: staged rows a `memory`-category rule forbade, deleted unretained.
   * `deferredToFirstParty`: rows left pending for a later fire, whose profile's model may classify them.
   * `unclassified`: rows whose classification failed, left pending.
   */
  drained: {
    drained: number;
    byNetwork: Record<string, number>;
    withheld: number;
    deferredToFirstParty: number;
    unclassified: number;
  };
  messageCount: number;
  profileId: string;
  durationMs?: number | undefined;
  /** Phases that failed after their retries; absent on older rows, where it's unknown. */
  failedPhases?: ObserverPhase[] | undefined;
  /** Per phase, the turns left to read (null: they couldn't be listed) and the turns that may have cost an extraction call. Absent on older rows. */
  turns?:
    | {
        corrections: { remaining: number | null; modelCalls: number };
        memories: { remaining: number | null; modelCalls: number };
      }
    | undefined;
  /** What reads the turns left next. Absent on older rows. */
  followUp?: FollowUpKind | undefined;
}

export interface EvolutionEventRow {
  id: string;
  conversationId: string;
  userId: string;
  triggeredBy: EvolutionTriggerValue;
  payload: EvolutionEventPayload;
  createdAt: Date;
}
