import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { type CreateSessionDeps, createSession } from "../sessions/create-session.js";
import { oweInboundArrived } from "../sessions/owe-inbound-arrived.js";
import { type ResolveSessionDeps, resolveSession } from "../sessions/resolve-session.js";
import type { KeyedInbound, TransportStore } from "../store/index.js";
import type { ChannelSessionReceive } from "../store/schema.js";
import { clientAddress, clientIdempotencyKey } from "./client-address.js";

/** Why an accept refused; nothing was written. */
export type DirectAcceptError =
  /** No active client holds the token. */
  | { kind: "unauthorized" }
  /** The channel's identity check refused the sender. */
  | { kind: "identity_rejected" }
  /** The client's key is on a message with a different text, time or address. */
  | { kind: "payload_mismatch" };

export interface DirectAccepted {
  inboundMessageId: string;
  conversationId: string;
  /** The key's row existed: this is what the first accept returned. */
  replayed: boolean;
}

export interface AcceptKeyedDeps {
  transportStore: ResolveSessionDeps["transportStore"] &
    CreateSessionDeps["transportStore"] &
    Pick<
      TransportStore,
      | "lockActiveDirectClient"
      | "findKeyedUserInbound"
      | "resolveUser"
      | "lockSession"
      | "insertKeyedUserInbound"
    >;
  agentStore: ResolveSessionDeps["agentStore"] & CreateSessionDeps["agentStore"];
  owedEvents: Pick<OwedEventStore, "record">;
}

export interface AcceptKeyedArgs {
  channelId: string;
  /** SHA-256 of the bearer token the request presented. */
  tokenHash: string;
  /** The client's name for the conversation. */
  address: string;
  text: string;
  platformTs: Date;
  /** The request's `Idempotency-Key`, as the client sent it. */
  idempotencyKey: string;
  idleTimeoutMs: number;
  defaultProfileId: string;
  receive: ChannelSessionReceive;
}

/**
 * Accept a Direct client's message under its idempotency key, in the caller's
 * transaction (design/transport/direct-ingress.md → Inbound). The client row
 * is locked `FOR SHARE` first, so the accept commits before a rotate or
 * revoke or not at all. A seen key replays its row, or refuses
 * `payload_mismatch`; an unseen one resolves or creates the address's
 * session, takes its share lock, inserts the keyed row and owes its
 * `inbound/arrived`. Two first attempts with one key converge: the loser's
 * insert raises `40001` against the winner's commit, its session rolls back
 * with it, and its retry replays.
 */
export async function acceptKeyed(
  deps: AcceptKeyedDeps,
  tx: Transaction,
  args: AcceptKeyedArgs,
): Promise<Result<DirectAccepted, DirectAcceptError>> {
  const { transportStore } = deps;
  const client = await transportStore.lockActiveDirectClient(tx, args.tokenHash);
  if (!client) return err({ kind: "unauthorized" });

  const idempotencyKey = clientIdempotencyKey(client.id, args.idempotencyKey);
  const platformAddress = clientAddress(client.id, args.address);

  const prior = await transportStore.findKeyedUserInbound(tx, idempotencyKey);
  if (prior) {
    if (!samePayload(prior, { text: args.text, platformTs: args.platformTs, platformAddress })) {
      return err({ kind: "payload_mismatch" });
    }
    return ok({
      inboundMessageId: prior.id,
      conversationId: prior.conversationId,
      replayed: true,
    });
  }

  const identity = await transportStore.resolveUser(tx, args.channelId, platformAddress);
  if (!identity) return err({ kind: "identity_rejected" });

  const resolved =
    (await resolveSession(deps, tx, {
      channelId: args.channelId,
      platformAddress,
      idleTimeoutMs: args.idleTimeoutMs,
    })) ??
    (await createSession(deps, tx, {
      channelId: args.channelId,
      platformAddress,
      userId: identity.userId,
      isPrivate: true,
      defaultProfileId: args.defaultProfileId,
      receive: args.receive,
    }));
  // The session is active in this snapshot or was inserted above; a close
  // committed since raises `40001` here, and the retry opens a new session.
  const session = await transportStore.lockSession(tx, resolved.id);
  if (!session) throw new Error(`session ${resolved.id} vanished under its share lock`);
  match(session.status)
    .with("active", () => undefined)
    .with("closed", () => {
      throw new Error(`session ${resolved.id} is closed under its share lock`);
    })
    .exhaustive();

  const inbound = await transportStore.insertKeyedUserInbound(tx, {
    channelSessionId: session.id,
    conversationId: session.conversationId,
    content: args.text,
    platformTs: args.platformTs,
    idempotencyKey,
  });
  if (!inbound.inserted) {
    // The snapshot found no row for the key, and a later commit raises `40001`.
    throw new Error(`inbound key ${idempotencyKey} conflicted with a row the snapshot missed`);
  }
  await oweInboundArrived(deps.owedEvents, tx, {
    conversationId: session.conversationId,
    inboundMessageId: inbound.id,
  });
  return ok({
    inboundMessageId: inbound.id,
    conversationId: session.conversationId,
    replayed: false,
  });
}

/** Text exactly, the time as an instant to the millisecond, the address exactly. */
function samePayload(
  prior: KeyedInbound,
  request: { text: string; platformTs: Date; platformAddress: string },
): boolean {
  return (
    prior.content === request.text &&
    prior.platformTs.getTime() === request.platformTs.getTime() &&
    prior.platformAddress === request.platformAddress
  );
}
