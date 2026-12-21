import { UUID_PATTERN } from "../../util/uuid.js";

const CLIENT_ADDRESS_RE = new RegExp(`^(${UUID_PATTERN})/(.*)$`, "s");

/**
 * The session address of a Direct client's conversation: the client's id, a
 * slash and the client's own name for it, so two clients never share one
 * (design/transport/direct-ingress.md → Clients).
 */
export function clientAddress(clientId: string, address: string): string {
  return `${clientId}/${address}`;
}

/** Whether `platformAddress` belongs to a client, as `clientAddress` builds it. */
export function isClientAddress(platformAddress: string): boolean {
  return CLIENT_ADDRESS_RE.test(platformAddress);
}

/** The client and its own address in a session address `clientAddress` built; null for any other. */
export function parseClientAddress(
  platformAddress: string,
): { clientId: string; address: string } | null {
  const match = CLIENT_ADDRESS_RE.exec(platformAddress);
  const clientId = match?.[1];
  const address = match?.[2];
  return clientId === undefined || address === undefined ? null : { clientId, address };
}

/** The inbound idempotency key of a client's `Idempotency-Key`, scoped by the client. */
export function clientIdempotencyKey(clientId: string, key: string): string {
  return `direct:${clientId}:${key}`;
}
