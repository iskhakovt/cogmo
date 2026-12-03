/**
 * Sending a checked request to the daemon and relaying its answer
 * (design/sandbox.md → Proxy Design → The forwarded request). Every path
 * here is one the proxy built from the route it classified, never the
 * request's own target.
 *
 * A normal forward goes through `http.request` without the hop-by-hop
 * headers, and its response streams back: whole, filtered to the task's
 * objects, read for the exec id it creates, or held until a child's or a
 * network's row has followed it. Every request but an upgrade is a normal forward, so
 * the client connection stays under Node's parser and a request pipelined
 * after one is classified on its own; an upgrade goes through
 * `upgrade-forward.ts`.
 */

import * as http from "node:http";
import { PassThrough, pipeline, type Transform } from "node:stream";
import { ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import {
  emptyBodyRequestHeaders,
  isAbortError,
  jsonRequestHeaders,
  pathOf,
  pipedRequestHeaders,
  readBody,
  rebuiltResponseHeaders,
  relayedResponseHeaders,
  respondJson,
  respondRejection,
} from "./http-io.js";
import { daemonFailed, type ProxyRejection } from "./rejection.js";
import {
  createdId,
  cutNetworkContainers,
  filterContainerList,
  filterNetworkList,
  filterVolumeList,
  taskEventFilter,
} from "./response-filters.js";
import type { TaskVolumeRow } from "./types.js";

const log = logger.child({ component: "sandbox.proxy" });

/**
 * Bound on a daemon reply the proxy reads whole: a container or network
 * list, a network inspect, an exec create's `{"Id": …}`, a create's
 * refusal, or an upgrade's refusal. A list of a few thousand containers
 * stays well under it.
 */
export const MAX_BUFFERED_REPLY_BYTES = 16 * 1024 * 1024;

/** The daemon socket, and the task's signal every connection to it is bound to. */
export interface Upstream {
  socketPath: string;
  signal: AbortSignal;
}

/** A checked request: what reaches the daemon and how its answer comes back. */
export interface Forward {
  /** The canonical path with the re-serialised query. */
  path: string;
  /** The client's body as it came, a JSON body the proxy rebuilt, or none at all. */
  body: { kind: "piped" } | { kind: "json"; bytes: Buffer } | { kind: "none" };
  response: ResponseRelay;
  /**
   * How long the daemon may take to send its whole reply, status line and
   * body, before the request is aborted; unbounded when absent. Cut off
   * before the status line, or during a body read whole, the client gets
   * `daemon_failed`; cut off mid-stream, its response ends. A row write
   * the status decides still follows the status.
   */
  deadlineMs?: number;
}

export type ResponseRelay =
  | { kind: "piped" }
  /** Keep only the containers whose ids the task owns. */
  | { kind: "container_list"; owned: ReadonlySet<string> }
  /**
   * Keep only the networks whose ids the task owns, and `bridge`, each with
   * its `Containers` cut to the containers the task owns.
   */
  | { kind: "network_list"; networks: ReadonlySet<string>; containers: ReadonlySet<string> }
  /** Cut the inspected network's `Containers` to the containers the task owns. */
  | { kind: "network_inspect"; containers: ReadonlySet<string> }
  /** Keep only the volumes the task owns: its rows' names, labelled with the row's task and instance. */
  | { kind: "volume_list"; volumes: ReadonlyArray<TaskVolumeRow> }
  /** Keep only the event lines of the task's own container and its children. */
  | { kind: "events"; taskContainerId: string }
  /** Record the `Id` of a 201, the exec the task may then start. */
  | { kind: "exec_created"; record: (execId: string) => void }
  /**
   * Follow the daemon's `status` in a child's or a network's row as soon as
   * its status line arrives, whether or not the body then does, and answer
   * once the row has followed it; a rejection replaces the daemon's answer.
   */
  | { kind: "row_transition"; settle: (status: number) => Promise<Result<void, ProxyRejection>> };

/**
 * Send the checked request and relay the daemon's answer. Resolves once the
 * exchange has ended: answered, failed, abandoned for a client gone before
 * the send, or, for an answer a row follows, once the row is written.
 */
export function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: Upstream,
  plan: Forward,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  // A client that is gone before the request is sent gets none sent.
  if (res.destroyed || req.socket.destroyed) {
    resolve();
    return promise;
  }
  const headers = match(plan.body)
    .with({ kind: "piped" }, () => pipedRequestHeaders(req))
    .with({ kind: "json" }, ({ bytes }) => jsonRequestHeaders(req, bytes))
    .with({ kind: "none" }, () => emptyBodyRequestHeaders(req))
    .exhaustive();
  // Once the daemon has answered, the relay of its reply answers the client.
  let replied = false;
  const deadline = new AbortController();
  const outgoing = http.request(
    {
      socketPath: upstream.socketPath,
      method: req.method,
      path: plan.path,
      headers,
      signal: AbortSignal.any([upstream.signal, deadline.signal]),
    },
    (reply) => {
      replied = true;
      relay(req, reply, res, plan.response).then(resolve);
    },
  );
  // The request closes once the reply's body is done or its connection is,
  // so the deadline runs on through a body the relay reads whole; it also
  // closes with neither a reply nor an error, as after a `101`.
  outgoing.once("close", () => clearTimeout(timer));
  const timer =
    plan.deadlineMs === undefined
      ? undefined
      : setTimeout(() => {
          if (replied)
            log.warn({ path: pathOf(req) }, "the daemon did not finish its reply in time");
          deadline.abort(new Error("the deadline passed"));
        }, plan.deadlineMs);
  // The proxy's own close of the daemon request, for a client that hung up:
  // not an upstream failure, and there is no one left to answer.
  const hungUp = new Error("the client hung up");
  outgoing.on("error", (cause) => {
    // Once the daemon has answered, the relay owns the client's answer and
    // the exchange's end: a failure mid-reply fails the read of a body read
    // whole, which the relay answers `daemon_failed`.
    if (!replied) resolve();
    if (cause === hungUp) return;
    if (deadline.signal.aborted && !replied) {
      log.warn({ path: pathOf(req) }, "the daemon did not answer in time");
      respondDaemonFailed(res, new Error("the daemon did not answer in time"));
      return;
    }
    if (!isAbortError(cause)) log.warn({ err: cause.message, path: pathOf(req) }, "upstream error");
    if (replied) return;
    respondDaemonFailed(res, cause);
  });
  // A client that hangs up before its answer is complete, even before the
  // daemon has answered at all (a `wait`), closes the daemon request with
  // it; a child's start, restart or removal, and a network's removal, go on,
  // since a row follows the answer.
  if (boundToClient(plan.response)) {
    res.once("close", () => {
      if (!res.writableFinished) outgoing.destroy(hungUp);
    });
  }
  match(plan.body)
    .with({ kind: "piped" }, () => req.pipe(outgoing))
    .with({ kind: "json" }, ({ bytes }) => outgoing.end(bytes))
    .with({ kind: "none" }, () => {
      // The client's body, if it sent one, goes nowhere.
      req.resume();
      outgoing.end();
    })
    .exhaustive();
  return promise;
}

/** Relay the daemon's answer; resolves once the relay has ended. */
function relay(
  req: http.IncomingMessage,
  reply: http.IncomingMessage,
  res: http.ServerResponse,
  how: ResponseRelay,
): Promise<void> {
  // A client that is gone gets nothing, but a row still follows the answer.
  if (res.destroyed && boundToClient(how)) {
    reply.resume();
    return Promise.resolve();
  }
  const status = reply.statusCode ?? 502;
  return (
    match(how)
      .returnType<Promise<void>>()
      // A streamed answer's headers go out at once, not with its first body
      // byte: `docker run` blocks on a `wait`'s headers before it starts the
      // container, and a quiet event stream sends no body for a long time.
      .with({ kind: "piped" }, () => {
        res.writeHead(status, relayedResponseHeaders(reply.headers));
        res.flushHeaders();
        return relayStream(req, reply, res, new PassThrough());
      })
      .with({ kind: "events" }, ({ taskContainerId }) => {
        if (status !== 200) {
          res.writeHead(status, relayedResponseHeaders(reply.headers));
          res.flushHeaders();
          return relayStream(req, reply, res, new PassThrough());
        }
        res.writeHead(status, rebuiltResponseHeaders(reply.headers, null));
        res.flushHeaders();
        return relayStream(req, reply, res, taskEventFilter(taskContainerId));
      })
      .with({ kind: "container_list" }, ({ owned }) =>
        relayBuffered(reply, res, (read) =>
          read.andThen((body) => (status === 200 ? filterContainerList(body, owned) : ok(body))),
        ),
      )
      .with({ kind: "network_list" }, ({ networks, containers }) =>
        relayBuffered(reply, res, (read) =>
          read.andThen((body) =>
            status === 200 ? filterNetworkList(body, { networks, containers }) : ok(body),
          ),
        ),
      )
      .with({ kind: "network_inspect" }, ({ containers }) =>
        relayBuffered(reply, res, (read) =>
          read.andThen((body) =>
            status === 200 ? cutNetworkContainers(body, containers) : ok(body),
          ),
        ),
      )
      .with({ kind: "volume_list" }, ({ volumes }) =>
        relayBuffered(reply, res, (read) =>
          read.andThen((body) => (status === 200 ? filterVolumeList(body, volumes) : ok(body))),
        ),
      )
      .with({ kind: "exec_created" }, ({ record }) =>
        relayBuffered(reply, res, (read) =>
          read.map((body) => {
            const created = status === 201 ? createdId(body) : null;
            if (created !== null) record(created);
            return body;
          }),
        ),
      )
      .with({ kind: "row_transition" }, ({ settle }) =>
        // The row write follows the status line and does not wait for the
        // body, so a reply cut short after it still moves the row.
        relayBuffered(reply, res, (read) => new ResultAsync(settle(status)).andThen(() => read)),
      )
      .exhaustive()
  );
}

/**
 * Stream the reply through `through` to the client. `pipeline` destroys
 * the reply, and with it the daemon connection, when the client hangs up.
 */
function relayStream(
  req: http.IncomingMessage,
  reply: http.IncomingMessage,
  res: http.ServerResponse,
  through: Transform,
): Promise<void> {
  return new Promise((resolve) => {
    pipeline(reply, through, res, (cause) => {
      if (cause !== null && cause !== undefined && !isAbortError(cause)) {
        log.debug({ err: cause.message, path: pathOf(req) }, "relayed stream ended early");
      }
      resolve();
    });
  });
}

/**
 * Read the whole reply, and answer with what `answer` makes of the read:
 * the body to send, or the rejection that replaces it.
 */
function relayBuffered(
  reply: http.IncomingMessage,
  res: http.ServerResponse,
  answer: (read: ResultAsync<Buffer, ProxyRejection>) => ResultAsync<Buffer, ProxyRejection>,
): Promise<void> {
  const relayed = answer(readReply(reply)).match(
    (body) => {
      // A client that hung up while a row was written gets nothing.
      if (res.destroyed) return;
      res.writeHead(reply.statusCode ?? 502, rebuiltResponseHeaders(reply.headers, body.length));
      res.end(body);
    },
    (rejection) => {
      if (res.destroyed) return;
      respondRejection(res, rejection);
    },
  );
  return relayed.catch((cause: unknown) => {
    const aborted = cause instanceof Error && isAbortError(cause);
    if (!aborted) log.error({ err: cause }, "relaying a buffered daemon reply failed");
    res.destroy();
  });
}

/**
 * A daemon reply read whole, up to `MAX_BUFFERED_REPLY_BYTES`; one that
 * passes the bound or ends early is `daemon_failed`.
 */
export function readReply(reply: http.IncomingMessage): ResultAsync<Buffer, ProxyRejection> {
  return new ResultAsync(readBody(reply, MAX_BUFFERED_REPLY_BYTES)).mapErr((failure) =>
    match(failure)
      .with({ kind: "too_large" }, ({ maxBytes }) =>
        daemonFailed(`Cogmo proxy: the daemon's reply exceeds ${maxBytes} bytes`),
      )
      .with({ kind: "malformed" }, () =>
        daemonFailed("Cogmo proxy: the daemon's reply ended early"),
      )
      .exhaustive(),
  );
}

/** Whether a forward ends with its client: all but one whose answer a row follows. */
function boundToClient(how: ResponseRelay): boolean {
  return match(how)
    .with({ kind: "piped" }, { kind: "container_list" }, { kind: "events" }, () => true)
    .with({ kind: "network_list" }, { kind: "network_inspect" }, () => true)
    .with({ kind: "volume_list" }, () => true)
    .with({ kind: "exec_created" }, () => true)
    .with({ kind: "row_transition" }, () => false)
    .exhaustive();
}

/** A forward whose daemon connection failed before the daemon answered: `daemon_failed`. */
function respondDaemonFailed(res: http.ServerResponse, cause: Error): void {
  if (res.destroyed) return;
  respondRejection(res, daemonFailed(`Cogmo proxy upstream error: ${cause.message}`));
}

/** A request whose checks threw: a bug, answered 500 if nothing was sent yet. */
export function respondInternalError(res: http.ServerResponse, message: string): void {
  if (!res.headersSent) respondJson(res, 500, { message });
}
