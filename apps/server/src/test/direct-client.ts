import type { DirectReply } from "@cogmo/contracts";
import { match } from "ts-pattern";
import { vi } from "vitest";
import type { CoreDeps, RuntimeDeps } from "../boot/stages.js";
import { addDirectClient } from "../transport/direct/add-client.js";
import { clientAddress } from "../transport/direct/client-address.js";
import type { Transport } from "../transport/transport.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { createWebServer, type WebServer } from "../web/server.js";
import { expectDefined, expectOk } from "./assertions.js";

/** A Direct client an integration file added through the store, with its raw token. */
export interface TestDirectClient {
  id: string;
  token: string;
  /** The session address of the client's own `address`, where a file seeds its sessions. */
  sessionAddress(address: string): string;
}

/** Register a Direct client and its reply cursor, as `cogmo direct-client add` does. */
export async function addTestDirectClient(
  app: Pick<CoreDeps, "runInTx" | "transportStore">,
  name: string,
): Promise<TestDirectClient> {
  const { id, token } = expectOk(
    await addDirectClient({ runInTx: app.runInTx, transportStore: app.transportStore }, { name }),
  );
  return { id, token, sessionAddress: (address) => clientAddress(id, address) };
}

/** The text an entry carries: a `reply`'s or a `notice`'s, none for `voice`. */
export function entryText(entry: DirectReply): string {
  return match(entry)
    .with({ kind: "voice" }, () => "")
    .with({ kind: "reply" }, { kind: "notice" }, ({ text }) => text)
    .exhaustive();
}

/** A client's reply feed as a test reads it: every entry kept in order. */
export interface ReplyFeed {
  /** How many entries have been read: a `from` that skips them. */
  readonly count: number;
  /** The entries read so far, in feed order. */
  entries(): ReadonlyArray<DirectReply>;
  /** Read every entry delivered so far. */
  drain(): Promise<void>;
  /** The first entry at index `from` or later that `predicate` accepts, reading on until one arrives. */
  waitFor(
    predicate: (entry: DirectReply) => boolean,
    opts: { timeoutMs: number; from: number; label: string },
  ): Promise<DirectReply>;
}

/**
 * A client's reply feed, read through the Direct channel's Transport from the
 * position it reached.
 */
export class FeedReader implements ReplyFeed {
  readonly #transport: Transport;
  readonly #tokenHash: string;
  #position = 0;
  readonly #entries: DirectReply[] = [];

  constructor(transport: Transport, client: Pick<TestDirectClient, "token">) {
    this.#transport = transport;
    this.#tokenHash = hashBearerToken(client.token);
  }

  get count(): number {
    return this.#entries.length;
  }

  entries(): ReadonlyArray<DirectReply> {
    return [...this.#entries];
  }

  async waitFor(
    predicate: (entry: DirectReply) => boolean,
    opts: { timeoutMs: number; from: number; label: string },
  ): Promise<DirectReply> {
    return vi.waitFor(
      async () => {
        const found = this.#entries.slice(opts.from).find(predicate);
        if (found !== undefined) return found;
        await this.drain();
        const read = this.#entries.slice(opts.from).find(predicate);
        if (read === undefined) throw new Error(`no feed entry ${opts.label} yet`);
        return read;
      },
      { timeout: opts.timeoutMs, interval: 250 },
    );
  }

  async drain(): Promise<void> {
    for (;;) {
      const page = expectOk(
        await this.#transport.directReplies.poll(
          this.#tokenHash,
          this.#position,
          0,
          new AbortController().signal,
        ),
      );
      if (page.replies.length === 0) return;
      this.#entries.push(...page.replies);
      this.#position = page.position;
    }
  }
}

/**
 * The web server `cogmo serve` starts, on a port of its own on loopback, for
 * a file that drives the Direct routes over HTTP. No SPA build and no login:
 * the Direct routes need neither.
 */
export async function startDirectWebServer(
  app: Pick<CoreDeps, "runInTx" | "webSessionStore" | "user"> &
    Pick<RuntimeDeps, "webTransport" | "directTransport" | "webStreamRegistry" | "liveness">,
): Promise<{ url: string; web: WebServer }> {
  const web = createWebServer({
    webTransport: app.webTransport,
    directTransport: app.directTransport,
    webSessionStore: app.webSessionStore,
    webStreamRegistry: app.webStreamRegistry,
    liveness: app.liveness,
    runInTx: app.runInTx,
    verifyLoginToken: () => false,
    ownerUserId: app.user.id,
    sessionTtlDays: 1,
    cookieSecure: false,
    staticRoot: "./no-spa-build",
    webDevAllowOrigin: null,
  });
  await new Promise<void>((resolve, reject) => {
    web.server.once("error", reject);
    web.server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = web.server.address();
  const port = expectDefined(
    typeof address === "object" && address !== null ? address.port : null,
    "the web server's port",
  );
  return { url: `http://127.0.0.1:${port}`, web };
}
