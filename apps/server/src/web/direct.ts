import type { IncomingMessage, ServerResponse } from "node:http";
import { DirectReplyPageSchema, DirectStatusSchema } from "@cogmo/contracts";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Transport } from "../transport/transport.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { readStrictJsonBody, sendBodyError } from "./body.js";

/**
 * The Direct channel's HTTP routes (design/transport/direct-ingress.md →
 * Routes). A registered client authenticates with its own bearer token; these
 * routes read no cookie, so the server dispatches them ahead of its CSRF gate.
 *
 *   POST   /api/direct/messages                    accept a user turn under an `Idempotency-Key`
 *   GET    /api/direct/messages/{inboundMessageId}  an accepted message's status
 *   GET    /api/direct/replies                     the client's reply feed, long-polled
 *   DELETE /api/direct/sessions/{address}           close the address's session (`/new`)
 */

export interface DirectRouteDeps {
  /** The Direct channel's Transport. */
  transport: Transport;
  /** Server-lifetime signal; once aborted, requests answer `503` and open polls end empty. */
  shutdownSignal: AbortSignal;
  /** The server's open feed polls. */
  polls: DirectPollSlots;
}

/** Feed polls open at once, across clients; one past it answers `429`. */
export const DIRECT_MAX_OPEN_POLLS = 16;

/** The longest `wait` a poll may ask, in seconds: under common proxies' read timeouts. */
const MAX_WAIT_SECONDS = 25;

/** A feed position: a non-negative integer Postgres' `bigint` and a JS number both hold exactly. */
const POSITION_RE = /^(0|[1-9][0-9]{0,14})$/;
const WAIT_RE = /^(0|[1-9][0-9]?)$/;

/** The open feed polls, each holding a slot until its response ends or its client goes. */
export class DirectPollSlots {
  #open = 0;
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
  }

  /** Take a slot; false when every slot is held. */
  acquire(): boolean {
    if (this.#open >= this.#max) return false;
    this.#open += 1;
    return true;
  }

  release(): void {
    this.#open -= 1;
  }
}

/** 1–255 printable ASCII characters, so never U+0000 or a lone surrogate. */
const IDEMPOTENCY_KEY_RE = /^[\x20-\x7e]{1,255}$/;

const BEARER_RE = /^Bearer ([^\s]+)$/;

const STATUS_PATH_RE = /^\/api\/direct\/messages\/([^/]+)$/;
const SESSION_PATH_RE = /^\/api\/direct\/sessions\/(.+)$/;

/**
 * A string Postgres stores and returns unchanged: well-formed Unicode (a lone
 * surrogate is stored as U+FFFD, so a retry would compare unequal) without
 * U+0000 (which `text` and `jsonb` refuse).
 */
const StoredString = z
  .string()
  .refine((s) => s.isWellFormed() && !s.includes("\u0000"), "not storable text");

/**
 * The instants `sentAt` may name, inclusive. Above the upper bound
 * `Date.toISOString()`, which the driver binds, writes an expanded `+YYYYYY`
 * year Postgres refuses; below the lower, Postgres refuses year 0, and the
 * read path's `new Date("00YY-…")` (Drizzle's `timestamptz` mapper) reads years
 * 1–99 as 19YY or 20YY, so a stored time would not replay equal.
 */
const SENT_AT_MIN_MS = Date.parse("0100-01-01T00:00:00.000Z");
const SENT_AT_MAX_MS = Date.parse("9999-12-31T23:59:59.999Z");

/** An ISO 8601 time whose instant, offset applied, lies within the bounds above. */
const SentAt = z.iso
  .datetime({ offset: true })
  .transform((iso) => new Date(iso))
  .refine((at) => {
    const ms = at.getTime();
    return ms >= SENT_AT_MIN_MS && ms <= SENT_AT_MAX_MS;
  }, "sentAt out of range");

/**
 * The client's name for a conversation, in the body or, percent-decoded, in
 * the path. Never `.` or `..`: a URL parser removes a dot segment from a
 * path, so a client could not name that address to close it.
 */
const Address = StoredString.min(1)
  .max(200)
  .refine((a) => a !== "." && a !== "..", "a dot segment");

const AcceptBody = z.object({
  address: Address,
  text: StoredString.min(1),
  sentAt: SentAt,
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

/**
 * `url` as the server's error log may carry it: a session close's path names
 * the client's address, so it is logged as its route template.
 */
export function loggableDirectUrl(url: string): string {
  return SESSION_PATH_RE.test(url.split("?", 1)[0] ?? "") ? "/api/direct/sessions/{address}" : url;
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
  if (method === "GET" && path === "/api/direct/replies") {
    await handleReplies(req, res, deps);
    return;
  }
  const statusId = method === "GET" ? STATUS_PATH_RE.exec(path)?.[1] : undefined;
  if (statusId !== undefined) {
    await handleStatus(req, res, statusId, deps);
    return;
  }
  const sessionAddress = method === "DELETE" ? SESSION_PATH_RE.exec(path)?.[1] : undefined;
  if (sessionAddress !== undefined) {
    await handleCloseSession(req, res, sessionAddress, deps);
    return;
  }
  sendText(res, 404, "Not Found");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The path segment percent-decoded, when it is an address an accept could have taken. */
function decodeAddress(encoded: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    // Malformed percent-encoding, or encoded bytes that are not UTF-8.
    return null;
  }
  const parsed = Address.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

async function handleStatus(
  req: IncomingMessage,
  res: ServerResponse,
  inboundMessageId: string,
  deps: DirectRouteDeps,
): Promise<void> {
  const tokenHash = bearerTokenHash(req);
  if (tokenHash === null) {
    sendText(res, 401, "Unauthorized");
    return;
  }
  const status = await deps.transport.directStatus(tokenHash, inboundMessageId);
  status.match(
    // Parsed against the contract, so a status outside it is a 500, not a body.
    (body) => sendJson(res, 200, DirectStatusSchema.parse(body)),
    (error) =>
      match(error)
        .with({ kind: "unauthorized" }, () => sendText(res, 401, "Unauthorized"))
        .with({ kind: "not_found" }, () => sendText(res, 404, "Not Found"))
        .exhaustive(),
  );
}

/** `after` and `wait` from the query, or null when either is malformed. */
function parseFeedQuery(req: IncomingMessage): { after: number; waitSeconds: number } | null {
  const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const after = query.get("after");
  const wait = query.get("wait");
  if (after !== null && !POSITION_RE.test(after)) return null;
  if (wait !== null && !WAIT_RE.test(wait)) return null;
  const waitSeconds = wait === null ? 0 : Number(wait);
  if (waitSeconds > MAX_WAIT_SECONDS) return null;
  return { after: after === null ? 0 : Number(after), waitSeconds };
}

/**
 * The client's feed after `after`, waiting up to `wait` seconds (0 when
 * absent) for an entry while the read is empty. A slot is held until the
 * response ends or the client disconnects, whichever is first: a disconnect
 * frees it at once and ends the poll wherever it is, and a shutdown ends
 * every open poll with an empty page.
 */
async function handleReplies(
  req: IncomingMessage,
  res: ServerResponse,
  deps: DirectRouteDeps,
): Promise<void> {
  if (deps.shutdownSignal.aborted) {
    sendText(res, 503, "Shutting down");
    return;
  }
  const query = parseFeedQuery(req);
  if (query === null) {
    sendText(res, 400, "Bad Request");
    return;
  }
  const tokenHash = bearerTokenHash(req);
  if (tokenHash === null) {
    sendText(res, 401, "Unauthorized");
    return;
  }
  if (!deps.polls.acquire()) {
    sendText(res, 429, "Too Many Requests");
    return;
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    deps.polls.release();
  };
  const gone = new AbortController();
  const onClose = () => {
    gone.abort();
    release();
  };
  res.on("close", onClose);
  // A socket that closed before the listener was attached emits nothing more.
  if (res.closed || req.socket.destroyed) onClose();
  try {
    const page = await deps.transport.directReplies.poll(
      tokenHash,
      query.after,
      query.waitSeconds * 1000,
      AbortSignal.any([gone.signal, deps.shutdownSignal]),
    );
    if (gone.signal.aborted) return;
    // A poll that answered as shutdown fired answers what shutdown does.
    if (deps.shutdownSignal.aborted) {
      sendJson(res, 200, { position: query.after, replies: [] });
      return;
    }
    page.match(
      (body) => sendJson(res, 200, DirectReplyPageSchema.parse(body)),
      (error) =>
        match(error)
          .with({ kind: "unauthorized" }, () => sendText(res, 401, "Unauthorized"))
          .exhaustive(),
    );
  } finally {
    res.off("close", onClose);
    release();
  }
}

async function handleCloseSession(
  req: IncomingMessage,
  res: ServerResponse,
  encodedAddress: string,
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
  const address = decodeAddress(encodedAddress);
  if (address === null) {
    sendText(res, 400, "Bad Request");
    return;
  }
  const closed = await deps.transport.closeDirectSession(tokenHash, address);
  closed.match(
    (body) => sendJson(res, 200, body),
    (error) =>
      match(error)
        .with({ kind: "unauthorized" }, () => sendText(res, 401, "Unauthorized"))
        .exhaustive(),
  );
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
    body = await readStrictJsonBody(req);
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

  const accepted = await deps.transport.acceptKeyed(tokenHash, address, text, sentAt, key);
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
