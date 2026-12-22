import type { DirectStatus } from "@cogmo/contracts";
import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { StoredContent } from "../../agent/stored-content.js";
import type { Transaction } from "../../db/index.js";
import { isUuid } from "../../util/uuid.js";
import type { TransportStore } from "../store/index.js";

/** Why a status read answered nothing. */
export type DirectStatusError =
  /** No active client holds the token. */
  | { kind: "unauthorized" }
  /** No inbound on the client's sessions has the id. */
  | { kind: "not_found" };

export interface ReadDirectStatusDeps {
  transportStore: Pick<
    TransportStore,
    "findActiveDirectClient" | "findClientInbound" | "findNewestTurnHolding" | "findTurnReply"
  >;
}

export interface ReadDirectStatusArgs {
  channelId: string;
  /** SHA-256 of the bearer token the request presented. */
  tokenHash: string;
  /** The id from the request path, as sent. */
  inboundMessageId: string;
}

/**
 * The status of a message a Direct client sent, read in the caller's
 * transaction from its inbound row and the turns that held it
 * (design/transport/direct-ingress.md → Status). Only the client holding the
 * token reads it: a row on any other session, and an id that is no UUID,
 * are `not_found`. A row its newest turn released is back in the queue, so
 * `pending`. A keyed row is never `legacy` or `exempt`, so one that is
 * throws, as does an `answered` row whose turn is neither `completed` nor
 * `interrupted`, and a `pending` row whose newest turn is `interrupted`,
 * which answers every row it holds.
 */
export async function readDirectStatus(
  deps: ReadDirectStatusDeps,
  tx: Transaction,
  args: ReadDirectStatusArgs,
): Promise<Result<DirectStatus, DirectStatusError>> {
  const { transportStore } = deps;
  const client = await transportStore.findActiveDirectClient(tx, args.tokenHash);
  if (!client) return err({ kind: "unauthorized" });
  if (!isUuid(args.inboundMessageId)) return err({ kind: "not_found" });

  const inbound = await transportStore.findClientInbound(tx, {
    channelId: args.channelId,
    clientId: client.id,
    inboundMessageId: args.inboundMessageId,
  });
  if (!inbound) return err({ kind: "not_found" });

  const status = await match(inbound.batchStatus)
    .returnType<Promise<DirectStatus>>()
    .with("claimed", async () => ({ state: "running" }))
    .with("answered", async () => {
      const answer =
        inbound.turnId === null
          ? undefined
          : await transportStore.findTurnReply(tx, inbound.turnId);
      if (!answer) {
        throw new Error(`inbound ${args.inboundMessageId}: answered, its turn not ended`);
      }
      return match(answer)
        .returnType<DirectStatus>()
        .with({ kind: "completed" }, ({ messageId, content }) => ({
          state: "answered",
          messageId,
          text: prose(content),
        }))
        .with({ kind: "interrupted" }, () => ({ state: "interrupted" }))
        .exhaustive();
    })
    .with("pending", async () => {
      const turn = await transportStore.findNewestTurnHolding(tx, {
        conversationId: inbound.conversationId,
        inboundMessageId: args.inboundMessageId,
      });
      if (!turn) return { state: "pending" };
      return match(turn)
        .returnType<DirectStatus>()
        .with({ status: "failed", failureKind: P.not("released") }, ({ failureKind }) => ({
          state: "failed",
          failureKind,
        }))
        .with(
          { status: "open" },
          { status: "paused" },
          { status: "completed" },
          { status: "failed", failureKind: "released" },
          () => ({ state: "pending" }),
        )
        .with({ status: "interrupted" }, () => {
          throw new Error(`inbound ${args.inboundMessageId}: pending, its turn interrupted`);
        })
        .exhaustive();
    })
    .with("legacy", "exempt", (held) => {
      throw new Error(`inbound ${args.inboundMessageId}: a keyed row held ${held}`);
    })
    .exhaustive();
  return ok(status);
}

/** A reply row's text: every text block, joined; empty for a reply of images only. */
function prose(content: StoredContent): string {
  if (typeof content === "string") return content;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}
