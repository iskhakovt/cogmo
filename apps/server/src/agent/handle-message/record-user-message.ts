import { err, ok, type Result } from "neverthrow";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import {
  type ArrivalRoute,
  type NormalizeArrivalDeps,
  normalizeArrival,
} from "../attachments/normalize-arrival.js";
import { contentToBlocks } from "../conversation/inbound-content.js";
import type { MemoryOrigin } from "../memory-tags.js";
import type { AgentStore } from "../store/index.js";
import {
  type RecordTurnUserMessageError,
  recordTurnUserMessage,
} from "../turn/record-turn-user-message.js";
import type { InboundRow, SubstitutedInbound } from "./inbound-batch.js";
import { freezeLimits, limitsPolicy } from "./resolve-turn-model.js";

export interface RecordUserMessageDeps extends Omit<NormalizeArrivalDeps, "attachments"> {
  agentStore: Pick<
    AgentStore,
    "insertMessage" | "getTurn" | "setTurnUserMessage" | "recordTurnOrigin"
  >;
  attachments: Pick<AttachmentStore, "download" | "read" | "put">;
  resolveProvider: LlmProviderResolver;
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
  args: {
    conversationId: string;
    snapshot: { profileId: string; model: string };
    /** The turn whose user row this is. */
    turnId: string;
    /** The pause generation the attempt's build read the turn at. */
    generation: number;
    /** The batch's greatest inbound: the cursor the user row is written with. */
    maxInboundId: string;
    substitutedMessages: ReadonlyArray<SubstitutedInbound>;
    origin: MemoryOrigin;
  },
): Promise<Result<{ userMessageId: string }, RecordTurnUserMessageError>> {
  const { snapshot } = args;
  const content = await normalizeArrival(
    deps,
    () => arrivalRoute(deps.resolveProvider, snapshot.model),
    args.substitutedMessages,
  );
  return recordTurnUserMessage(
    {
      runInTx: deps.runInTx,
      turnStore: deps.agentStore,
      transcriptStore: deps.agentStore,
    },
    {
      conversationId: args.conversationId,
      turnId: args.turnId,
      generation: args.generation,
      row: {
        content,
        profileId: snapshot.profileId,
        model: snapshot.model,
        lastInboundMessageId: args.maxInboundId,
      },
      origin: args.origin,
    },
  );
}

/**
 * The route the turn's attachments are capped to: the snapshot's model, as
 * `resolveTurnModel` will resolve it. A routing change between the two is
 * a concurrent operator action, and the cutoff absorbs any overrun.
 */
async function arrivalRoute(
  resolveProvider: LlmProviderResolver,
  model: string,
): Promise<ArrivalRoute> {
  const { provider, limits: rowLimits } = await resolveProvider(model);
  const limits = freezeLimits(model, provider, rowLimits);
  const { budget, attachmentBudget } = limitsPolicy(limits);
  return {
    budget: attachmentBudget,
    textDocumentBytes: limits.attachments.textDocumentBytes,
    textDocumentTokens: Math.floor(budget / 4),
    countTokens: (text) =>
      provider.countTokens({ model, system: "", messages: [{ role: "user", content: text }] }),
  };
}
