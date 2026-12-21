import type { DirectReply } from "@cogmo/contracts";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { DirectAcceptance, DirectApi, DirectApiError } from "./http-client.js";

/** How long a line waits for its reply, from the first accept attempt. */
export const CONSOLE_TURN_TIMEOUT_MS = 120_000;

/**
 * How long an `answered` line waits for its feed entry before printing the
 * status route's text: delivery runs after the reply is persisted.
 */
const FEED_GRACE_MS = 10_000;

/** The feed poll's wait while a line is open, in seconds: how often its status is read. */
const OPEN_LINE_WAIT_SECONDS = 2;

/** The first retry's delay; each later one doubles, up to the cap. */
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 5_000;

export interface DirectConsoleDeps {
  api: DirectApi;
  /** The console's own address: every line goes there. */
  address: string;
  print(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** A fresh `Idempotency-Key`, minted once per line. */
  newKey(): string;
}

/** What became of one line. */
export type LineOutcome =
  | { kind: "answered" }
  /** The turn holding the line failed; the conversation's next message retries it. */
  | { kind: "failed"; failureKind: string }
  /** No reply before the deadline, or the server stayed unreachable. */
  | { kind: "timed_out" }
  /** The server refused the line; a retry meets the same answer. */
  | { kind: "refused"; error: DirectApiError }
  /** The token is unknown, rotated out or revoked: nothing more will work. */
  | { kind: "unauthorized" };

/**
 * The console's conversation with cogmo over the Direct routes: each line is
 * accepted under a key of its own, retried with that key and its first
 * `sentAt` while the server is unreachable or answers `5xx`, then answered
 * once the line's status is `answered` and the feed has delivered that reply
 * on the console's address. Every feed entry read on the way is printed.
 */
export class DirectConsole {
  readonly #deps: DirectConsoleDeps;
  /** The feed position read up to. */
  #position = 0;
  /** The `reply` entries read on the console's address, by message id. */
  readonly #replied = new Set<string>();

  constructor(deps: DirectConsoleDeps) {
    this.#deps = deps;
  }

  /**
   * Read the feed to its end without printing it, so the console shows only
   * what arrives from now on. Resolves to how many entries it passed.
   */
  async catchUp(deadlineMs: number): Promise<Result<number, LineOutcome>> {
    let passed = 0;
    for (;;) {
      const page = await this.#retrying(
        () => this.#deps.api.replies(this.#position, 0),
        deadlineMs,
      );
      if (page.isErr()) return err(failure(page.error));
      if (page.value.replies.length === 0) return ok(passed);
      passed += page.value.replies.length;
      this.#position = page.value.position;
    }
  }

  /** Close the console's session: the next line opens a new conversation. */
  async newConversation(): Promise<Result<void, LineOutcome>> {
    const deadline = this.#deps.now() + CONSOLE_TURN_TIMEOUT_MS;
    const closed = await this.#retrying(
      () => this.#deps.api.closeSession(this.#deps.address),
      deadline,
    );
    return closed.map(() => undefined).mapErr(failure);
  }

  /** Send one line and wait for its reply, printing the feed as it arrives. */
  async send(text: string): Promise<LineOutcome> {
    const { api, address } = this.#deps;
    const deadline = this.#deps.now() + CONSOLE_TURN_TIMEOUT_MS;
    const idempotencyKey = this.#deps.newKey();
    const sentAt = new Date(this.#deps.now());
    const accepted = await this.#retrying(
      () => api.accept({ address, text, sentAt, idempotencyKey }),
      deadline,
    );
    if (accepted.isErr()) return failure(accepted.error);
    return this.#awaitReply(accepted.value, deadline);
  }

  async #awaitReply(accepted: DirectAcceptance, deadline: number): Promise<LineOutcome> {
    let answeredAt: number | null = null;
    while (this.#deps.now() < deadline) {
      const read = await this.#readFeed(deadline);
      if (read.isErr()) return read.error;
      const status = await this.#deps.api.status(accepted.inboundMessageId);
      // A status read the server could not answer is read again on the next pass.
      if (status.isErr() && retryable(status.error)) continue;
      if (status.isErr()) return failure(status.error);
      const outcome = match(status.value)
        .with({ state: "pending" }, { state: "running" }, () => null)
        .with({ state: "failed" }, ({ failureKind }): LineOutcome => {
          this.#deps.print(`(the turn failed: ${failureKind}; your next message retries it)`);
          return { kind: "failed", failureKind };
        })
        .with({ state: "answered" }, ({ messageId, text }): LineOutcome | null => {
          if (this.#replied.has(messageId)) return { kind: "answered" };
          answeredAt ??= this.#deps.now();
          if (this.#deps.now() - answeredAt < FEED_GRACE_MS) return null;
          this.#deps.print(text === "" ? "(answered with images only)" : text);
          this.#deps.print("(read from the message's status: its feed entry has not arrived)");
          return { kind: "answered" };
        })
        .exhaustive();
      if (outcome !== null) return outcome;
    }
    return { kind: "timed_out" };
  }

  /**
   * One feed poll, printing its entries and moving the position on. A full
   * page returns at once, so the next poll reads the next page.
   */
  async #readFeed(deadline: number): Promise<Result<void, LineOutcome>> {
    const page = await this.#retrying(
      () => this.#deps.api.replies(this.#position, OPEN_LINE_WAIT_SECONDS),
      deadline,
    );
    if (page.isErr()) return err(failure(page.error));
    for (const entry of page.value.replies) this.#show(entry);
    this.#position = page.value.position;
    return ok(undefined);
  }

  #show(entry: DirectReply): void {
    const own = entry.address === this.#deps.address;
    const prefix = own ? "" : `[${entry.address}] `;
    const lines = match(entry)
      .with({ kind: "reply" }, (reply) => {
        if (own) this.#replied.add(reply.messageId);
        return [
          ...(reply.text === "" ? [] : [reply.text]),
          ...reply.images.map(
            (image) => `[image: ${image.mediaType}, ${byteLength(image.data)} bytes]`,
          ),
          ...(reply.expired ? ["[an image of this reply has expired]"] : []),
        ];
      })
      .with({ kind: "voice" }, ({ voice }) => [
        voice === null
          ? "[voice: expired]"
          : `[voice: ${voice.mediaType}, ${byteLength(voice.data)} bytes]`,
      ])
      .with({ kind: "notice" }, ({ text }) => [`[notice] ${text}`])
      .exhaustive();
    for (const line of lines) this.#deps.print(`${prefix}${line}`);
  }

  /** `call`, retried with backoff while it is `busy` or `unavailable` and the deadline allows. */
  async #retrying<T>(
    call: () => Promise<Result<T, DirectApiError>>,
    deadline: number,
  ): Promise<Result<T, DirectApiError>> {
    for (let attempt = 0; ; attempt++) {
      const result = await call();
      if (result.isOk() || !retryable(result.error)) return result;
      const delay = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);
      if (this.#deps.now() + delay >= deadline) return result;
      await this.#deps.sleep(delay);
    }
  }
}

function retryable(error: DirectApiError): boolean {
  return match(error)
    .with({ kind: "busy" }, { kind: "unavailable" }, () => true)
    .with(
      { kind: "unauthorized" },
      { kind: "identity_rejected" },
      { kind: "payload_mismatch" },
      { kind: "refused" },
      { kind: "unexpected" },
      () => false,
    )
    .exhaustive();
}

/** The outcome a call's final error leaves the line in. */
function failure(error: DirectApiError): LineOutcome {
  return match(error)
    .with({ kind: "unauthorized" }, (): LineOutcome => ({ kind: "unauthorized" }))
    .with({ kind: "busy" }, { kind: "unavailable" }, (): LineOutcome => ({ kind: "timed_out" }))
    .with(
      { kind: "identity_rejected" },
      { kind: "payload_mismatch" },
      { kind: "refused" },
      { kind: "unexpected" },
      (refusal): LineOutcome => ({ kind: "refused", error: refusal }),
    )
    .exhaustive();
}

/** The decoded size of base64 `data`. */
function byteLength(data: string): number {
  return Buffer.from(data, "base64").length;
}
