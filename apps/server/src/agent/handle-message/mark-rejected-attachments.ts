import type { Logger } from "pino";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { Durable } from "../../inngest/durable.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AttachmentRejection } from "../../transport/store/schema.js";
import { llmIterStepId } from "../loop.js";
import type { TranscriptStore } from "../store/index.js";
import type { TurnStore } from "../store/turns.js";
import { refOriginals } from "../stored-content.js";
import type { ProviderRefusal } from "../turn-step-runner.js";
import { countTokensStepId } from "./compact-turn.js";

export interface MarkRejectedAttachmentsDeps {
  runInTx: Transactor;
  agentStore: Pick<TranscriptStore, "getLastAssistantMessage" | "listUserRowsAfter"> &
    Pick<TurnStore, "findTurnByExecutionKey">;
  transportStore: Pick<TransportStore, "rejectAttachmentOriginals">;
}

/**
 * Whether a refused request was the first of its kind to carry the turn's
 * rows: the first count, or the first iteration. A later count or iteration
 * carried them after the provider accepted them once.
 */
function isFirstRequest(step: string): boolean {
  return step === countTokensStepId(1) || step === llmIterStepId(1);
}

/**
 * What a refusal says about the turn's attachments: a 413 is a request over
 * the size cap, which attachments reach, and a 400 a request the provider
 * can't read. Null when it marks nothing: another status, a request after
 * one the provider accepted, or no refusal from a chat turn's step.
 */
export function rejectionOf(
  refusal: Pick<ProviderRefusal, "status" | "step"> | null,
): AttachmentRejection | null {
  if (refusal === null || !isFirstRequest(refusal.step)) return null;
  return match(refusal.status)
    .returnType<AttachmentRejection | null>()
    .with(400, () => "bad_request")
    .with(413, () => "too_large")
    .otherwise(() => null);
}

/**
 * Mark `rejection` on the originals the turn's rows carried, in `tx`: the
 * user rows after the conversation's last reply up to the turn's own, less
 * those a later row re-sent. Returns how many it marked; none for a turn with
 * no user row.
 */
export async function markTurnOriginals(
  tx: Transaction,
  deps: Pick<MarkRejectedAttachmentsDeps, "agentStore" | "transportStore">,
  args: { conversationId: string; executionKey: string; rejection: AttachmentRejection },
): Promise<number> {
  const { conversationId } = args;
  const turn = await deps.agentStore.findTurnByExecutionKey(tx, args.executionKey);
  const userRow = turn?.userMessageId ?? null;
  if (userRow === null) return 0;
  const lastReply = await deps.agentStore.getLastAssistantMessage(tx, conversationId);
  const rows = await deps.agentStore.listUserRowsAfter(tx, {
    conversationId,
    afterMessageId: lastReply?.id ?? null,
  });
  // UUIDv7 text compares in the order the rows were written.
  const [sent, later] = R.partition(rows, (row) => row.id <= userRow);
  const resent = new Set(later.flatMap(({ content }) => refOriginals(content)));
  const originals = sent
    .flatMap(({ content }) => refOriginals(content))
    .filter((path) => !resent.has(path));
  return deps.transportStore.rejectAttachmentOriginals(tx, originals, args.rejection);
}

/**
 * A turn whose first count or iteration the provider refused with a 400 or
 * 413 marks the originals its rows carried `rejected`
 * (design/transport/attachments.md → Rejected attachments), so the next turn
 * loads and re-batches them as the rejection placeholder. Its rows are the
 * user rows after the conversation's last reply up to the failed turn's own
 * user row (`turns.user_message_id`), by row id: its own and the failed
 * batches it re-sent. An original a later turn's row re-sent is left to that
 * turn: its reply shows the provider takes it, and its own refusal marks it.
 * A turn with no user row sent nothing, and marks nothing.
 *
 * Caught around the step: only a permanently failed one reaches the catch,
 * and degrading to a log is the designed channel, since the next turn sends
 * the attachments again and its own failure marks them.
 *
 * Step: `mark-rejected-attachments`, planned only on such a refusal, which
 * the failure event fixes.
 */
export async function markRejectedAttachments(
  step: Pick<Durable, "run">,
  deps: MarkRejectedAttachmentsDeps,
  args: {
    conversationId: string;
    /** The failed run's turn key. */
    executionKey: string;
    refusal: Pick<ProviderRefusal, "status" | "step"> | null;
    turnLogger: Logger;
  },
): Promise<void> {
  const { conversationId, turnLogger } = args;
  const rejection = rejectionOf(args.refusal);
  if (rejection === null) return;
  try {
    await step.run("mark-rejected-attachments", async () => {
      const marked = await deps.runInTx((tx) =>
        markTurnOriginals(tx, deps, {
          conversationId,
          executionKey: args.executionKey,
          rejection,
        }),
      );
      if (marked > 0) {
        turnLogger.info({ rejection, marked }, "the provider refused the turn's attachments");
      }
      return marked;
    });
  } catch (err) {
    turnLogger.error({ err }, "could not mark the refused turn's attachments");
  }
}
