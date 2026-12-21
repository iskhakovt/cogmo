import { NonRetriableError } from "inngest";
import { err, ok, type Result } from "neverthrow";
import type { Durable } from "../../inngest/durable.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import {
  type ArrivalRoute,
  type NormalizeArrivalDeps,
  normalizeArrival,
} from "../attachments/normalize-arrival.js";
import { contentToBlocks } from "../conversation/inbound-content.js";
import type { AgentStore } from "../store/index.js";
import {
  type RecordTurnUserMessageError,
  recordTurnUserMessage,
} from "../turn/record-turn-user-message.js";
import { asNonRetriable } from "../turn-step-runner.js";
import {
  type InboundRow,
  type SubstitutedInbound,
  substituteTranscripts,
} from "./inbound-batch.js";
import { freezeLimits, limitsPolicy, resolveOrFail } from "./resolve-turn-model.js";

export interface RecordUserMessageDeps extends Omit<NormalizeArrivalDeps, "attachments"> {
  agentStore: Pick<AgentStore, "insertMessage" | "getTurn" | "setTurnUserMessage">;
  attachments: Pick<AttachmentStore, "download" | "read" | "put">;
  resolveProvider: LlmProviderResolver;
}

export interface RecordUserMessageArgs {
  conversationId: string;
  inboundMessages: ReadonlyArray<InboundRow>;
  voiceBundle: VoiceBundle | undefined;
  snapshot: { profileId: string; model: string };
  /** The turn whose user row this is. */
  turnId: string;
  /** The batch's greatest inbound: the cursor the user row is written with. */
  maxInboundId: string;
}

export interface RecordedUserMessage {
  substitutedMessages: ReadonlyArray<SubstitutedInbound>;
}

/**
 * Transcribe the batch's voice notes and write the turn's user row, its
 * attachments normalized to refs and placeholders capped to the turn's route
 * (design/transport/attachments.md), with `turns.user_message_id` in the same
 * transaction ({@link recordTurnUserMessage}): a re-run after the commit
 * writes nothing.
 *
 * Steps, in order: `transcribe-voice` (only when the batch carries voice),
 * `create-user-message`.
 */
export async function recordUserMessage(
  step: Pick<Durable, "run">,
  deps: RecordUserMessageDeps,
  args: RecordUserMessageArgs,
): Promise<RecordedUserMessage> {
  const { inboundMessages, voiceBundle } = args;

  // Voice transcription runs in a durable `step.run` boundary — STT is
  // a billable LLM-adjacent call, so Inngest retries replay from the
  // step cache (exactly-once on second attempt) instead of re-charging
  // the provider. Cached value is just an array of transcripts in the
  // same order as voice_ref blocks; OGG bytes never enter step state.
  // Runs BEFORE create-user-message so the persisted message contains
  // the actual transcript text rather than a path-only JSON literal.
  const transcripts = hasVoice(inboundMessages)
    ? await step.run("transcribe-voice", async () => {
        const transcribed = await transcribeVoice(deps, { inboundMessages, voiceBundle });
        if (transcribed.isErr()) {
          // The resolver returns no bundle only for absent or invalid
          // config, which a retry would find unchanged.
          throw new NonRetriableError(NO_STT_MESSAGE);
        }
        return transcribed.value;
      })
    : [];

  const substitutedMessages = substituteTranscripts(inboundMessages, transcripts);

  await step.run("create-user-message", async () => {
    const recorded = await writeTurnUserRow(deps, { ...args, substitutedMessages });
    if (recorded.isErr()) {
      // A turn settled before its user row: its rows are released, and no
      // retry of this run can answer them.
      throw asNonRetriable(new Error(`turn ${args.turnId} settled before its user row`));
    }
  });

  return { substitutedMessages };
}

const NO_STT_MESSAGE =
  "voice block received but no STT provider configured — run `cogmo setup` and configure voice, or insert a `voice_config` row pointing at valid `secrets` entries";

/** Whether the batch carries a voice note to transcribe. */
function hasVoice(inboundMessages: ReadonlyArray<InboundRow>): boolean {
  return voiceRefs(inboundMessages).length > 0;
}

function voiceRefs(inboundMessages: ReadonlyArray<InboundRow>) {
  return inboundMessages
    .flatMap((m) => contentToBlocks(m.content))
    .filter((b) => b.type === "voice_ref");
}

/**
 * The batch's voice notes transcribed, in the order their blocks appear;
 * `no_stt` when the batch carries voice and no STT provider is configured.
 */
export async function transcribeVoice(
  deps: { attachments: Pick<AttachmentStore, "download"> },
  args: { inboundMessages: ReadonlyArray<InboundRow>; voiceBundle: VoiceBundle | undefined },
): Promise<Result<string[], { kind: "no_stt" }>> {
  const refs = voiceRefs(args.inboundMessages);
  if (refs.length === 0) return ok([]);
  const stt = args.voiceBundle?.stt;
  if (!stt) return err({ kind: "no_stt" });
  const out: string[] = [];
  for (const ref of refs) {
    const bytes = await deps.attachments.download(ref.path);
    const result = await stt.provider.stt({
      audio: bytes,
      mediaType: ref.mediaType,
      model: stt.model,
    });
    out.push(result.text);
  }
  return ok(out);
}

/**
 * The turn's user row: the batch's attachments normalized to refs, and the
 * row and `turns.user_message_id` written in one transaction
 * ({@link recordTurnUserMessage}), so a re-run after the commit writes
 * nothing. `turn_settled` when the turn settled before its user row.
 */
export async function writeTurnUserRow(
  deps: RecordUserMessageDeps,
  args: Pick<RecordUserMessageArgs, "conversationId" | "snapshot" | "turnId" | "maxInboundId"> & {
    substitutedMessages: ReadonlyArray<SubstitutedInbound>;
  },
): Promise<Result<{ userMessageId: string }, RecordTurnUserMessageError>> {
  const { snapshot } = args;
  const content = await normalizeArrival(
    deps,
    () => arrivalRoute(deps.resolveProvider, snapshot.model),
    args.substitutedMessages,
  );
  return recordTurnUserMessage(
    { runInTx: deps.runInTx, turnStore: deps.agentStore, transcriptStore: deps.agentStore },
    {
      conversationId: args.conversationId,
      turnId: args.turnId,
      row: {
        content,
        profileId: snapshot.profileId,
        model: snapshot.model,
        lastInboundMessageId: args.maxInboundId,
      },
    },
  );
}

/**
 * The route the turn's attachments are capped to: the snapshot's model, as
 * `freeze-model-limits` will resolve it. A routing change between the two is
 * a concurrent operator action, and the cutoff absorbs any overrun.
 */
async function arrivalRoute(
  resolveProvider: LlmProviderResolver,
  model: string,
): Promise<ArrivalRoute> {
  const { provider, limits: rowLimits } = await resolveOrFail(resolveProvider, model);
  const limits = freezeLimits(model, provider, rowLimits);
  const { budget, attachmentBudget } = limitsPolicy(limits);
  if (attachmentBudget === null) {
    throw new Error("freezeLimits resolved no attachment limits");
  }
  return {
    budget: attachmentBudget,
    textDocumentBytes: limits.attachments?.textDocumentBytes,
    textDocumentTokens: Math.floor(budget / 4),
    countTokens: (text) =>
      provider.countTokens({ model, system: "", messages: [{ role: "user", content: text }] }),
  };
}
