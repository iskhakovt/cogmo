import {
  type DirectReplyPage,
  DirectReplyPageSchema,
  type DirectStatus,
  DirectStatusSchema,
} from "@cogmo/contracts";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

/**
 * Why a call to the Direct routes failed (design/transport/direct-ingress.md
 * → Routes). `busy` and `unavailable` are worth retrying; the rest are not.
 */
export type DirectApiError =
  /** `401`: the token is unknown, rotated out or revoked. */
  | { kind: "unauthorized" }
  /** `403`: the channel's identity check refused the sender. */
  | { kind: "identity_rejected" }
  /** `422`: the key is on a message with a different text, time or address. */
  | { kind: "payload_mismatch" }
  /** `400`, `404` or `413`: the request itself is wrong, so a retry meets the same answer. */
  | { kind: "refused"; status: number }
  /** `429`: every feed poll slot is held. */
  | { kind: "busy" }
  /** No response, or a `5xx`: the server is unreachable, shutting down or failed the request. */
  | { kind: "unavailable" }
  /** A status or body outside the contract. */
  | { kind: "unexpected"; status: number };

export interface DirectAcceptance {
  conversationId: string;
  inboundMessageId: string;
  /** The key's message was accepted before; these are the first accept's values. */
  replayed: boolean;
}

export interface DirectAcceptRequest {
  /** The client's name for the conversation. */
  address: string;
  text: string;
  sentAt: Date;
  /** Reused on every retry of one message, with the same `sentAt`. */
  idempotencyKey: string;
}

/** A failure kind this client does not know, as a later server may send. */
type UnknownFailureKind = "unknown";

/**
 * A message's status as this client reads it: `DirectStatus`, with a failure
 * of a kind it does not know as `unknown`. A state it does not know reads
 * `running`.
 */
export type DirectLineStatus =
  | Exclude<DirectStatus, { state: "failed" }>
  | {
      state: "failed";
      failureKind: Extract<DirectStatus, { state: "failed" }>["failureKind"] | UnknownFailureKind;
    };

/**
 * The Direct routes, as a client calls them. Each call ends when `signal`
 * aborts, the body read included, as `unavailable`.
 */
export interface DirectApi {
  accept(
    request: DirectAcceptRequest,
    signal: AbortSignal,
  ): Promise<Result<DirectAcceptance, DirectApiError>>;
  status(
    inboundMessageId: string,
    signal: AbortSignal,
  ): Promise<Result<DirectLineStatus, DirectApiError>>;
  /** The feed after `after`, waiting up to `waitSeconds` (0–25) while it is empty. */
  replies(
    after: number,
    waitSeconds: number,
    signal: AbortSignal,
  ): Promise<Result<DirectReplyPage, DirectApiError>>;
  closeSession(
    address: string,
    signal: AbortSignal,
  ): Promise<Result<{ closedSessionId: string | null }, DirectApiError>>;
}

const AcceptedSchema = z.object({ conversationId: z.string(), inboundMessageId: z.string() });
const ClosedSchema = z.object({ closedSessionId: z.string().nullable() });
/** A failure whose kind the contract does not list. */
const AnyFailureSchema = z.object({ state: z.literal("failed") });
/** A status whose `state` this client does not know reads `running`. */
const AnyStateSchema = z.object({ state: z.string() });

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * A client of the Direct channel's HTTP routes, holding one client's bearer
 * token. One attempt per call: retrying, and reusing a key across retries, is
 * the caller's policy. No error or value it returns carries the token.
 */
export class DirectHttpClient implements DirectApi {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetch: Fetch;

  constructor(baseUrl: string, token: string, fetchFn: Fetch) {
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
    this.#token = token;
    this.#fetch = fetchFn;
  }

  async accept(
    request: DirectAcceptRequest,
    signal: AbortSignal,
  ): Promise<Result<DirectAcceptance, DirectApiError>> {
    const called = await this.#call(
      "/api/direct/messages",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": request.idempotencyKey,
        },
        body: JSON.stringify({
          address: request.address,
          text: request.text,
          sentAt: request.sentAt.toISOString(),
        }),
        signal,
      },
      202,
      AcceptedSchema,
    );
    return called.map(({ body, headers }) => ({
      ...body,
      replayed: headers.get("Idempotent-Replayed") === "true",
    }));
  }

  async status(
    inboundMessageId: string,
    signal: AbortSignal,
  ): Promise<Result<DirectLineStatus, DirectApiError>> {
    const called = await this.#call(
      `/api/direct/messages/${encodeURIComponent(inboundMessageId)}`,
      { method: "GET", signal },
      200,
      z.unknown(),
    );
    return called.andThen(({ body }): Result<DirectLineStatus, DirectApiError> => {
      const known = DirectStatusSchema.safeParse(body);
      if (known.success) return ok(known.data);
      if (AnyFailureSchema.safeParse(body).success) {
        return ok({ state: "failed", failureKind: "unknown" });
      }
      return AnyStateSchema.safeParse(body).success
        ? ok({ state: "running" })
        : err({ kind: "unexpected", status: 200 });
    });
  }

  async replies(
    after: number,
    waitSeconds: number,
    signal: AbortSignal,
  ): Promise<Result<DirectReplyPage, DirectApiError>> {
    const query = new URLSearchParams({ after: String(after), wait: String(waitSeconds) });
    const called = await this.#call(
      `/api/direct/replies?${query}`,
      { method: "GET", signal },
      200,
      DirectReplyPageSchema,
    );
    return called.map(({ body }) => body);
  }

  async closeSession(
    address: string,
    signal: AbortSignal,
  ): Promise<Result<{ closedSessionId: string | null }, DirectApiError>> {
    const called = await this.#call(
      `/api/direct/sessions/${encodeURIComponent(address)}`,
      { method: "DELETE", signal },
      200,
      ClosedSchema,
    );
    return called.map(({ body }) => body);
  }

  /**
   * One request: its body parsed against `schema` when it answers `success`,
   * else the error its status means. `unavailable` when no response arrives,
   * its body breaks off or `init.signal` aborts either.
   */
  async #call<S extends z.ZodType>(
    path: string,
    init: RequestInit,
    success: number,
    schema: S,
  ): Promise<Result<{ body: z.infer<S>; headers: Headers }, DirectApiError>> {
    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(`${this.#baseUrl}${path}`, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${this.#token}` },
      });
      text = await res.text();
    } catch {
      // A refused connection, a reset, a body cut short or the caller's
      // deadline: fetch and the body read reject, never with a response.
      return err({ kind: "unavailable" });
    }
    if (res.status !== success) return err(refusal(res.status));
    const parsed = schema.safeParse(parseJson(text));
    return parsed.success
      ? ok({ body: parsed.data, headers: res.headers })
      : err({ kind: "unexpected", status: res.status });
  }
}

/** What a status other than the route's success means; its body, read, is not used. */
function refusal(status: number): DirectApiError {
  if (status === 401) return { kind: "unauthorized" };
  if (status === 403) return { kind: "identity_rejected" };
  if (status === 422) return { kind: "payload_mismatch" };
  if (status === 429) return { kind: "busy" };
  if (status === 400 || status === 404 || status === 413) return { kind: "refused", status };
  if (status >= 500) return { kind: "unavailable" };
  return { kind: "unexpected", status };
}

/** The JSON `text` holds, or undefined when it holds none. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
