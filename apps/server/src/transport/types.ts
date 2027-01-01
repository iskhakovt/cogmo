import type { Result } from "neverthrow";
import type { JsonValue } from "type-fest";
import { z } from "zod";
import { CodingTaskFailureReasonSchema } from "../agent/coding/types.js";
import type { StreamEvent } from "../llm/types.js";
import { SkillSpecSchema } from "../skills/draft/spec.js";
import { SKILL_RISK_REASONS } from "../skills/risk-reasons.js";
import { skillDraftBlockedReason, skillRiskTier } from "../skills/store/schema.js";
import { SkillEffectsSchema } from "../skills/types.js";
import type { OutboundVoice, RenderedMessage } from "./adapter-module.js";
import { boundaryResolvedReason } from "./boundary/resolved-reason.js";
import type { Transport } from "./transport.js";

/** Why a receive loop is retrying: a 409 backoff (`conflict`), or an outcome the platform client retries itself. */
export type RetryCause =
  | "conflict"
  | "network"
  | "rate_limited"
  | "server_error"
  | "client_error"
  | "bad_reply"
  | "unknown";

/** `code` is normalized and is all `/health` shows; `detail` is the platform's text, for logs, which mask the token. */
export interface ChannelError {
  readonly code: string;
  readonly detail: string | null;
}

/** Where a channel's receive loop is. Times are monotonic ms (`performance.now()`). */
export type LoopState =
  | { readonly kind: "starting" }
  | { readonly kind: "receiving" }
  | {
      readonly kind: "retrying";
      readonly since: number;
      readonly cause: RetryCause;
      readonly error: ChannelError;
    }
  | {
      readonly kind: "failed";
      readonly reason: "unauthorized" | "rejected" | "ended";
      readonly error: ChannelError | null;
    }
  | { readonly kind: "stopped" };

/** A channel's receive loop, projected from its adapter's state (design/liveness.md → Channel contract). */
export interface ChannelLiveness {
  readonly state: LoopState;
  /** The later of the last valid update batch or finished update, and the current run's start or backoff. */
  readonly progressAt: number;
  /** When handling the update in hand began; null with none in hand. */
  readonly handlingSince: number | null;
  /** Conflict restarts in a row; zero once a run resets the streak. */
  readonly conflicts: number;
  readonly thresholds: { readonly staleAfterMs: number; readonly wedgedAfterMs: number };
}

/** What a `live` or `pending_approval` message shows, as `DeployOutcome` (`skills/deploy/load-deploy-outcome.ts`). */
const deployedOutcomeFields = {
  skillId: z.string(),
  /** The `skill_deploys` row; while pending, the id approve and deny name. */
  deployId: z.string(),
  skillName: z.string(),
  riskTier: z.enum(skillRiskTier.enumValues),
  gitSha: z.string(),
  facts: z.object({
    description: z.string(),
    effects: z.object({
      declared: SkillEffectsSchema.readonly(),
      detected: SkillEffectsSchema.readonly(),
    }),
    hosts: z.array(z.string()).readonly(),
    secrets: z.array(z.object({ name: z.string(), boundTo: z.string().nullable() })).readonly(),
    dependencies: z.array(z.string()).readonly(),
    schedule: z.string().nullable(),
    reasons: z.array(z.enum(SKILL_RISK_REASONS)).readonly(),
    priorGitSha: z.string().nullable(),
  }),
};

/** How a register ended, as a channel posts it. */
const SkillDeployOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("live"), ...deployedOutcomeFields }),
  z.object({ status: z.literal("pending_approval"), ...deployedOutcomeFields }),
  z.object({
    status: z.literal("rejected"),
    /** The coding task whose register it was, for the adapter's log line. */
    taskId: z.string(),
    /** Empty when register refused before it read the manifest. */
    skillName: z.string(),
    /** The branch's tip; empty when the branch has none. */
    gitSha: z.string(),
    errors: z.array(z.string()).readonly(),
  }),
]);

/** What a skill draft asks its owner (design/skill-drafts.md → What the user sees). */
const SkillDraftCardSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("spec"),
    spec: SkillSpecSchema,
    /** Everything the skill may touch, a line each (`specPermissions`). */
    permissions: z.array(z.string()).readonly(),
  }),
  z.object({
    kind: z.literal("stuck"),
    reason: z.enum(skillDraftBlockedReason.enumValues),
    /** What refused the code, for a reason that has findings. */
    findings: z.array(z.string()).readonly(),
    /** How the coding task ended, for a reason that is the task's. */
    taskFailure: z
      .object({ reason: CodingTaskFailureReasonSchema, detail: z.string().nullable() })
      .nullable(),
    canRetry: z.boolean(),
  }),
]);

/**
 * An outbound action a running adapter performs on its channel
 * (design/transport/adapters.md → Channel actions). Plain data, so an
 * adapter in another process can take it over RPC; each kind of action is
 * one variant.
 */
export const ChannelActionSchema = z.discriminatedUnion("kind", [
  /** Rewrite a resolved boundary hold's prompt to its outcome and clear its keyboard. */
  z.object({
    kind: z.literal("edit_boundary_prompt"),
    boundaryId: z.string(),
    platformAddress: z.string(),
    promptMessageId: z.string(),
    reason: z.enum(boundaryResolvedReason),
  }),
  /** Post a parked pipeline gate's Approve / Cancel keyboard to a session. */
  z.object({
    kind: z.literal("post_pipeline_gate"),
    platformAddress: z.string(),
    runId: z.string(),
    gateKey: z.string(),
    pipelineName: z.string(),
    stageId: z.string(),
    /** The gate's prose instructions, rendered above the keyboard. */
    prompt: z.string(),
    timeoutMs: z.number().int().positive(),
  }),
  /** Post a pipeline definition's preview to a session, with the button that activates that version. */
  z.object({
    kind: z.literal("post_pipeline_activation"),
    platformAddress: z.string(),
    definitionId: z.string(),
    /** What ties the button to the preview, `activationRequest`'s. */
    token: z.string(),
    name: z.string(),
    version: z.number().int().positive(),
    /** Shown whole, as plain text. */
    preview: z.string(),
  }),
  /** Post a notice of Cogmo's own to a session, shown whole as plain text. */
  z.object({
    kind: z.literal("post_notice"),
    platformAddress: z.string(),
    text: z.string(),
  }),
  /** Follow a coding task's progress in a session: one renderer per task and chat. */
  z.object({
    kind: z.literal("follow_coding_task"),
    platformAddress: z.string(),
    taskId: z.string(),
  }),
  /** Post a coding task's failure that no run renders to a session. */
  z.object({
    kind: z.literal("post_coding_failure"),
    platformAddress: z.string(),
    /** Which task failed, for the adapter's log line. */
    taskId: z.string(),
    reason: CodingTaskFailureReasonSchema,
    /** What the task's row says went wrong beyond the reason; null when it says nothing. */
    detail: z.string().nullable(),
    /** The pushed branch; null when the task never pushed one. */
    branch: z.string().nullable(),
  }),
  /** Post how a register ended to a session: a deploy with its buttons, or a rejection's errors. */
  z.object({
    kind: z.literal("post_skill_deploy_outcome"),
    platformAddress: z.string(),
    outcome: SkillDeployOutcomeSchema,
  }),
  /** Post the card of a skill draft that waits on its owner, with its buttons. */
  z.object({
    kind: z.literal("post_skill_draft_card"),
    platformAddress: z.string(),
    draftId: z.string(),
    /** The park the card is for, which its buttons name. */
    parkSeq: z.number().int().nonnegative(),
    skillName: z.string(),
    card: SkillDraftCardSchema,
  }),
  /**
   * Post what a scheduled skill returned (design/skills-runs.md → Scheduled
   * results). `text` is from outside: an adapter shows it as plain text.
   */
  z.object({
    kind: z.literal("post_skill_result"),
    platformAddress: z.string(),
    /** The `notices` row. */
    messageId: z.string(),
    conversationId: z.string(),
    text: z.string(),
  }),
]);

export type ChannelAction = z.infer<typeof ChannelActionSchema>;

export type ChannelActionKind = ChannelAction["kind"];

/** Each kind of action's own outcomes. A failed action is an outcome the adapter logs, never a throw. */
export interface ChannelActionOutcomes {
  edit_boundary_prompt: "edited" | "edit_failed";
  post_pipeline_gate: "posted" | "post_failed";
  post_pipeline_activation: "posted" | "post_failed";
  /** `post_unknown`: the chat may have it, or a part of it. */
  post_notice: "posted" | "post_failed" | "post_unknown";
  follow_coding_task: "following" | "follow_failed";
  post_coding_failure: "posted" | "post_failed";
  post_skill_deploy_outcome: "posted" | "post_failed";
  post_skill_draft_card: "posted" | "post_failed";
  post_skill_result: "posted" | "post_failed";
}

type Performed = {
  [K in ChannelActionKind]: { kind: "performed"; action: K; outcome: ChannelActionOutcomes[K] };
};

/** What an adapter answers to an action of kind `K`: performed, with that kind's outcome, or `unsupported`. */
export type ChannelActionVerdict<K extends ChannelActionKind> =
  Performed[K] | { kind: "unsupported" };

/**
 * What a delivery is part of: the persisted reply message it carries. A
 * delivery with none is a notice, such as a failure notice, with no message
 * behind it. An adapter may ignore it; the Direct adapter keys its feed
 * entries by it (design/transport/direct-ingress.md → Replies).
 */
export interface DeliveryContext {
  messageId: string;
}

/**
 * Running adapter instance — handles platform-specific delivery.
 * Batch-only: receives the complete message after persist.
 */
export interface Adapter {
  stop(): Promise<void>;
  /** The receive loop's projection; `null` for an adapter with no loop of its own. */
  liveness(): ChannelLiveness | null;
  deliver(
    platformAddress: string,
    content: RenderedMessage | JsonValue,
    context?: DeliveryContext,
  ): Promise<void>;
  /**
   * Optional voice delivery — adapters that support voice messages
   * implement this; others omit it and the delivery router skips them
   * for voice fan-out. Called once per active session per turn after
   * the orchestrator has TTS'd the assistant text.
   */
  sendVoice?(
    platformAddress: string,
    audio: OutboundVoice,
    context?: DeliveryContext,
  ): Promise<void>;
  /** Optional: perform an outbound action on this channel. An adapter without it supports none. */
  act?(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>>;
}

/**
 * Streaming adapter — delivers tokens in real-time via progressive message editing.
 * Separate interface from Adapter — no inheritance. An adapter class may implement both.
 */
export interface StreamingAdapter {
  stop(): Promise<void>;
  /** Same contract as `Adapter.liveness`. */
  liveness(): ChannelLiveness | null;
  openStream(
    platformAddress: string,
    streamKey: string,
    opts: StreamOpts | undefined,
    /** The conversation the stream's text belongs to. */
    conversationId: string,
  ): Promise<StreamHandle>;
  /**
   * Tell the clients showing the conversation to read its history again. For a
   * channel whose clients read it; it must not throw.
   */
  historyChanged?(conversationId: string): void;
  /** Same shape as Adapter.sendVoice — optional capability flag. */
  sendVoice?(
    platformAddress: string,
    audio: OutboundVoice,
    context?: DeliveryContext,
  ): Promise<void>;
  /** Same contract as `Adapter.act`. */
  act?(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>>;
}

/**
 * Per-turn presentation knobs derived from the active profile and passed to
 * the streaming adapter when the stream opens. Adapters may ignore knobs that
 * don't apply (a future SSE-style web stream wouldn't honor chunkChars at
 * all). Today: Telegram honors both.
 *
 * `chunkChars` — soft cap on a single message's source length before the
 *   adapter rotates to a new message. Lower for short-burst UX.
 * `allowEdits` — when false, the adapter never edits a message mid-stream;
 *   it only emits whole chunks on boundary/finish, drops tool/status
 *   banners (they're a streaming-edit affordance), and surfaces progress
 *   via the platform-native typing indicator.
 */
export interface StreamOpts {
  chunkChars: number;
  allowEdits: boolean;
}

/**
 * Handle to an in-progress stream delivery.
 * The adapter is a renderer — it decides how to display each StreamEvent.
 *
 * Delivery failures come back as values, never as rejections. A handle that
 * fails stops writing: every later call errs with the same reason, and the
 * adapter's next `openStream` for the stream key returns a fresh handle.
 */
export interface StreamHandle {
  push(event: StreamEvent): Promise<Result<void, string>>;
  /** Write out what remains; resolves once the stream has settled. */
  finish(): Promise<Result<void, string>>;
  /** Close the stream showing `error`; resolves once the stream has settled. */
  abort(error: string): Promise<Result<void, string>>;
  /**
   * Whether the handle keeps its own progress hint, such as a typing
   * indicator, off the chat. It changes nothing the handle shows of the
   * stream, a push doesn't lift it, and a repeat does nothing. Local and
   * synchronous: it waits for no platform call and never throws.
   */
  setQuiet(quiet: boolean): void;
  /**
   * The object paths of the generated media the stream key delivered to the
   * chat, across the handles opened for it there, read after `finish`. Empty
   * for a stream that shows no media.
   */
  sentMedia(): ReadonlyArray<string>;
}

export function isStreamingAdapter(
  adapter: Adapter | StreamingAdapter,
): adapter is StreamingAdapter {
  return "openStream" in adapter;
}

/**
 * Factory — connect to platform, return a ready-to-use adapter.
 * The runtime calls this once per channel row in the DB.
 *
 * @public The adapter-plugin contract in design/transport/adapters.md.
 */
export type StartAdapter<T extends Adapter = Adapter> = (
  transport: Transport,
  credentials: JsonValue,
) => Promise<T>;
