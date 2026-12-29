import { stripVTControlCharacters } from "node:util";
import type { DirectReply } from "@cogmo/contracts";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type {
  DirectAcceptance,
  DirectApi,
  DirectApiError,
  DirectLineStatus,
} from "./http-client.js";

/** How long a line waits for its reply, from the first accept attempt. */
export const CONSOLE_TURN_TIMEOUT_MS = 120_000;

/**
 * How long an `answered` line waits for its feed entry before printing the
 * status route's text, within the line's deadline: delivery runs after the
 * reply is persisted.
 */
const FEED_GRACE_MS = 10_000;

/** The feed poll's wait while a line is open, in seconds: how often its status is read. */
const OPEN_LINE_WAIT_SECONDS = 2;

/** The first retry's delay; each later one doubles, up to the cap. */
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 5_000;

/** The longest delay `AbortSignal.timeout` honours: 2^31 - 1 ms, about 24.8 days. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface DirectConsoleDeps {
  api: DirectApi;
  /** The console's own address: every line goes there. */
  address: string;
  print(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** A fresh `Idempotency-Key`, minted once per line. */
  newKey(): string;
  /** A signal that aborts after `ms`: one request's share of its deadline. */
  timeout(ms: number): AbortSignal;
}

/**
 * How far a start-up catch-up read: `complete` once it reached the feed's end,
 * `incomplete` when the deadline came first or the server stopped answering.
 */
export type CatchUp =
  | { kind: "complete"; skipped: number }
  | { kind: "incomplete"; skipped: number; reason: "deadline" | "unreachable" };

/** The console's conversation with cogmo, one line at a time. */
export interface ConsoleSession {
  /**
   * Read the feed without printing it until its end or `deadlineMs`, so the
   * console shows what arrives from then on.
   */
  catchUp(deadlineMs: number): Promise<Result<CatchUp, LineOutcome>>;
  /** Close the console's session: the next line opens a new conversation. */
  newConversation(): Promise<Result<void, LineOutcome>>;
  /** Send one line and wait for its reply, printing the feed as it arrives. */
  send(text: string): Promise<LineOutcome>;
}

/** The reply a line's status named once it said `answered`, and when it first did. */
interface Answered {
  messageId: string;
  text: string;
  at: number;
}

/** What a status read decides: the line is done, or stays open with what is known. */
type Verdict = { kind: "done"; outcome: LineOutcome } | { kind: "open"; answered: Answered | null };

/** What became of one line. */
export type LineOutcome =
  | { kind: "answered" }
  /** The turn holding the line failed; the conversation's next message retries it. */
  | { kind: "failed"; failureKind: string }
  /** A newer message stopped the line's turn; the newer one's reply answers both. */
  | { kind: "interrupted" }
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
 * on the console's address, or once its status says `answered` and the grace
 * or the deadline runs out, from the status text. Every feed entry read on
 * the way is printed. Every request ends by the deadline it serves.
 */
export class DirectConsole implements ConsoleSession {
  readonly #deps: DirectConsoleDeps;
  /** The feed position read up to. */
  #position = 0;
  /** The `reply` entries read on the console's address, by message id. */
  readonly #replied = new Set<string>();
  /** Replies printed from their status text, whose entry's text is not printed again. */
  readonly #printedFromStatus = new Set<string>();

  constructor(deps: DirectConsoleDeps) {
    this.#deps = deps;
  }

  async catchUp(deadlineMs: number): Promise<Result<CatchUp, LineOutcome>> {
    let skipped = 0;
    while (this.#deps.now() < deadlineMs) {
      const page = await this.#retrying(
        (signal) => this.#deps.api.replies(this.#position, 0, signal),
        deadlineMs,
      );
      if (page.isErr()) {
        // A server that stays unreachable or busy leaves catch-up incomplete, not failed.
        return match(failure(page.error))
          .with(
            { kind: "timed_out" },
            (): Result<CatchUp, LineOutcome> =>
              ok({ kind: "incomplete", skipped, reason: "unreachable" }),
          )
          .with(
            { kind: "answered" },
            { kind: "failed" },
            { kind: "interrupted" },
            { kind: "refused" },
            { kind: "unauthorized" },
            (outcome): Result<CatchUp, LineOutcome> => err(outcome),
          )
          .exhaustive();
      }
      if (page.value.replies.length === 0) return ok({ kind: "complete", skipped });
      skipped += page.value.replies.length;
      this.#position = page.value.position;
    }
    return ok({ kind: "incomplete", skipped, reason: "deadline" });
  }

  async newConversation(): Promise<Result<void, LineOutcome>> {
    const deadline = this.#deps.now() + CONSOLE_TURN_TIMEOUT_MS;
    const closed = await this.#retrying(
      (signal) => this.#deps.api.closeSession(this.#deps.address, signal),
      deadline,
    );
    return closed.map(() => undefined).mapErr(failure);
  }

  async send(text: string): Promise<LineOutcome> {
    const { api, address } = this.#deps;
    const deadline = this.#deps.now() + CONSOLE_TURN_TIMEOUT_MS;
    const idempotencyKey = this.#deps.newKey();
    const sentAt = new Date(this.#deps.now());
    const accepted = await this.#retrying(
      (signal) => api.accept({ address, text, sentAt, idempotencyKey }, signal),
      deadline,
    );
    if (accepted.isErr()) return failure(accepted.error);
    return this.#awaitReply(accepted.value, deadline);
  }

  async #awaitReply(accepted: DirectAcceptance, deadline: number): Promise<LineOutcome> {
    let answered: Answered | null = null;
    // Until no poll of a second fits before the deadline: a shorter one would spin.
    while (this.#waitWithin(deadline) > 0) {
      const read = await this.#readFeed(deadline);
      if (read.isErr()) return this.#ended(read.error, answered);
      if (answered !== null && this.#replied.has(answered.messageId)) return { kind: "answered" };
      // A feed read can end past the deadline; the line then ends below.
      if (this.#deps.now() >= deadline) break;
      const status = await this.#deps.api.status(
        accepted.inboundMessageId,
        this.#signalBy(deadline),
      );
      // A status read the server could not answer is read again on the next pass.
      if (status.isErr() && retryable(status.error)) continue;
      if (status.isErr()) return failure(status.error);
      const next: { outcome: LineOutcome | null; answered: Answered | null } = match(
        this.#judge(status.value, answered),
      )
        .with({ kind: "done" }, ({ outcome }) => ({ outcome, answered }))
        .with({ kind: "open" }, (open) => ({ outcome: null, answered: open.answered }))
        .exhaustive();
      if (next.outcome !== null) return next.outcome;
      answered = next.answered;
    }
    return answered === null ? { kind: "timed_out" } : this.#fromStatus(answered);
  }

  /** A line the feed read ended: answered from the status text if the deadline ran out after it said so. */
  #ended(outcome: LineOutcome, answered: Answered | null): LineOutcome {
    return match(outcome)
      .with({ kind: "timed_out" }, (timedOut) =>
        answered === null ? timedOut : this.#fromStatus(answered),
      )
      .with(
        { kind: "answered" },
        { kind: "failed" },
        { kind: "interrupted" },
        { kind: "refused" },
        { kind: "unauthorized" },
        (o) => o,
      )
      .exhaustive();
  }

  /** What a status read decides: the line's outcome, or what is known while it stays open. */
  #judge(status: DirectLineStatus, answered: Answered | null): Verdict {
    return match(status)
      .with({ state: "pending" }, { state: "running" }, (): Verdict => ({ kind: "open", answered }))
      .with({ state: "failed" }, ({ failureKind }): Verdict => {
        this.#print(`(the turn failed: ${failureKind}; your next message retries it)`);
        return { kind: "done", outcome: { kind: "failed", failureKind } };
      })
      .with({ state: "interrupted" }, (): Verdict => {
        this.#print("(stopped for a newer message; its reply answers both)");
        return { kind: "done", outcome: { kind: "interrupted" } };
      })
      .with({ state: "answered" }, ({ messageId, text }): Verdict => {
        if (this.#replied.has(messageId)) {
          return { kind: "done", outcome: { kind: "answered" } };
        }
        const known = answered ?? { messageId, text, at: this.#deps.now() };
        if (this.#deps.now() - known.at < FEED_GRACE_MS) return { kind: "open", answered: known };
        return { kind: "done", outcome: this.#fromStatus(known) };
      })
      .exhaustive();
  }

  /** Print what the server sent, without the control characters that would act on the terminal. */
  #print(line: string): void {
    this.#deps.print(stripVTControlCharacters(line).replace(/[^\P{Cc}\n\t]/gu, ""));
  }

  /** Print the reply from its status text; its feed entry's text, if it arrives, is not printed again. */
  #fromStatus(answered: { messageId: string; text: string }): LineOutcome {
    this.#printedFromStatus.add(answered.messageId);
    this.#print(answered.text === "" ? "(answered with images only)" : answered.text);
    this.#print("(read from the message's status: its feed entry has not arrived)");
    return { kind: "answered" };
  }

  /**
   * One feed poll, printing its entries and moving the position on. A full
   * page returns at once, so the next poll reads the next page.
   */
  async #readFeed(deadline: number): Promise<Result<void, LineOutcome>> {
    const page = await this.#retrying(
      (signal) => this.#deps.api.replies(this.#position, this.#waitWithin(deadline), signal),
      deadline,
    );
    if (page.isErr()) return err(failure(page.error));
    for (const entry of page.value.replies) this.#show(entry);
    this.#position = page.value.position;
    return ok(undefined);
  }

  /**
   * A request's signal, aborting at `deadline`: the one place a duration
   * reaches `timeout`, held within [0, MAX_TIMEOUT_MS]. A deadline that far
   * off, or infinite, gets the cap.
   */
  #signalBy(deadline: number): AbortSignal {
    const left = deadline - this.#deps.now();
    const ms = Number.isFinite(left) ? Math.min(Math.max(0, left), MAX_TIMEOUT_MS) : MAX_TIMEOUT_MS;
    return this.#deps.timeout(ms);
  }

  /** The long poll's wait, in seconds, ending at least a second before the deadline. */
  #waitWithin(deadline: number): number {
    const left = Math.floor((deadline - this.#deps.now()) / 1000) - 1;
    return Math.max(0, Math.min(OPEN_LINE_WAIT_SECONDS, left));
  }

  #show(entry: DirectReply): void {
    const own = entry.address === this.#deps.address;
    const prefix = own ? "" : `[${entry.address}] `;
    const lines = match(entry)
      .with({ kind: "reply" }, (reply) => {
        if (own) this.#replied.add(reply.messageId);
        const printed = own && this.#printedFromStatus.has(reply.messageId);
        return [
          ...(reply.text === "" || printed ? [] : [reply.text]),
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
    for (const line of lines) this.#print(`${prefix}${line}`);
  }

  /**
   * `call`, retried with backoff while it is `busy` or `unavailable` and the
   * deadline allows; each attempt's signal aborts at the deadline.
   */
  async #retrying<T>(
    call: (signal: AbortSignal) => Promise<Result<T, DirectApiError>>,
    deadline: number,
  ): Promise<Result<T, DirectApiError>> {
    for (let attempt = 0; ; attempt++) {
      const result = await call(this.#signalBy(deadline));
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
