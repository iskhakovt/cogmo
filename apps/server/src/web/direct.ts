import type { IncomingMessage, ServerResponse } from "node:http";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Transport } from "../transport/transport.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { readJsonBody, sendBodyError } from "./body.js";

/**
 * The Direct channel's HTTP routes (design/transport/direct-ingress.md →
 * Routes). A registered client authenticates with its own bearer token; these
 * routes read no cookie, so the server dispatches them ahead of its CSRF gate.
 *
 *   POST /api/direct/messages   accept a user turn under an `Idempotency-Key`
 */

export interface DirectRouteDeps {
  /** The Direct channel's Transport. */
  transport: Transport;
  /** Server-lifetime signal; once aborted, requests answer `503`. */
  shutdownSignal: AbortSignal;
}

/** 1–255 printable ASCII characters, so never U+0000 or a lone surrogate. */
const IDEMPOTENCY_KEY_RE = /^[\x20-\x7e]{1,255}$/;

const BEARER_RE = /^Bearer ([^\s]+)$/;

/**
 * A string Postgres stores and returns unchanged: well-formed Unicode (a lone
 * surrogate is stored as U+FFFD, so a retry would compare unequal) without
 * U+0000 (which `text` and `jsonb` refuse).
 */
const StoredString = z
  .string()
  .refine((s) => s.isWellFormed() && !s.includes("\u0000"), "not storable text");

const AcceptBody = z.object({
  address: StoredString.min(1).max(200),
  text: StoredString.min(1),
  sentAt: z.iso.datetime({ offset: true }),
});

function sendText(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(message);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The SHA-256 of the request's bearer token, or null without one. The token goes no further. */
function bearerTokenHash(req: IncomingMessage): string | null {
  const token = BEARER_RE.exec(headerValue(req, "authorization") ?? "")?.[1];
  return token === undefined ? null : hashBearerToken(token);
}

/** Dispatch a `/api/direct/...` request. */
export async function handleDirect(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: DirectRouteDeps,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "POST" && path === "/api/direct/messages") {
    await handleAccept(req, res, deps);
    return;
  }
  sendText(res, 404, "Not Found");
}

async function handleAccept(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DirectRouteDeps,
): Promise<void> {
  if (deps.shutdownSignal.aborted) {
    sendText(res, 503, "Shutting down");
    return;
  }
  const tokenHash = bearerTokenHash(req);
  if (tokenHash === null) {
    sendText(res, 401, "Unauthorized");
    return;
  }
  const key = headerValue(req, "idempotency-key");
  if (key === undefined || !IDEMPOTENCY_KEY_RE.test(key)) {
    sendText(res, 400, "Idempotency-Key must be 1-255 printable ASCII characters");
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendBodyError(res, err);
    return;
  }
  const parsed = AcceptBody.safeParse(body);
  if (!parsed.success) {
    sendText(res, 400, "Bad Request");
    return;
  }
  const { address, text, sentAt } = parsed.data;

  const accepted = await deps.transport.acceptKeyed(
    tokenHash,
    address,
    text,
    new Date(sentAt),
    key,
  );
  if (accepted.isErr()) {
    match(accepted.error)
      .with({ kind: "unauthorized" }, () => sendText(res, 401, "Unauthorized"))
      .with({ kind: "identity_rejected" }, () => sendText(res, 403, "identity_rejected"))
      .with({ kind: "payload_mismatch" }, () =>
        sendText(res, 422, "Idempotency-Key reused with a different payload"),
      )
      .exhaustive();
    return;
  }
  const { conversationId, inboundMessageId, replayed } = accepted.value;
  res.writeHead(202, {
    "Content-Type": "application/json",
    ...(replayed && { "Idempotent-Replayed": "true" }),
  });
  res.end(JSON.stringify({ conversationId, inboundMessageId }));
}
