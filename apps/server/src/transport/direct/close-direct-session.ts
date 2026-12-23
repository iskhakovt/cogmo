import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { TransportStore } from "../store/index.js";
import { clientAddress } from "./client-address.js";

/** Why a close refused; nothing was written. */
export type CloseDirectSessionError =
  /** No active client holds the token. */
  { kind: "unauthorized" };

export interface CloseDirectSessionDeps {
  transportStore: Pick<TransportStore, "lockActiveDirectClient" | "closeActiveSession">;
}

export interface CloseDirectSessionArgs {
  channelId: string;
  /** SHA-256 of the bearer token the request presented. */
  tokenHash: string;
  /** The client's name for the conversation. */
  address: string;
}

/**
 * A Direct client's `/new`: close the active session at its `address`, if
 * any, in the caller's transaction (design/transport/direct-ingress.md →
 * Routes). The client row is locked `FOR SHARE` first, as an accept locks it,
 * so the close commits before a rotate or revoke or not at all. The
 * conversation, its inbound rows and any turn on them are left as they are;
 * the address's next message opens a new conversation.
 */
export async function closeDirectSession(
  deps: CloseDirectSessionDeps,
  tx: Transaction,
  args: CloseDirectSessionArgs,
): Promise<Result<{ closedSessionId: string | null }, CloseDirectSessionError>> {
  const { transportStore } = deps;
  const client = await transportStore.lockActiveDirectClient(tx, args.tokenHash);
  if (!client) return err({ kind: "unauthorized" });

  const closed = await transportStore.closeActiveSession(
    tx,
    args.channelId,
    clientAddress(client.id, args.address),
  );
  return ok({
    closedSessionId: match(closed)
      .with({ kind: "closed" }, ({ sessionId }) => sessionId)
      .with({ kind: "none" }, () => null)
      .exhaustive(),
  });
}
