/**
 * Sending a checked container, network or volume create to the daemon, and
 * recording the object it makes before answering (design/sandbox.md → Proxy
 * Design → Child containers, Network and volume policy). The daemon's
 * answer is read whole: on a 201 the proxy reads the object it names and
 * records its row, and only then answers the client, so every later request
 * on the object finds the row it is owned by.
 *
 * A create is not sent once its client is gone. Once sent, it is bound to
 * neither the client's connection nor the task's sockets: a client that
 * hangs up then still gets its object a row. The create
 * is cut off by its 60-second deadline, and by `upstream.signal`, which
 * teardown fires once it has waited for creates in flight: either aborts an
 * unanswered daemon request, or an unwritten row. A container or network
 * whose row was cut off is removed, as is an unnamed create's volume; a
 * named create's volume is kept (`volume-writes.ts`).
 */

import * as http from "node:http";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { describeError } from "../../util/describe-error.js";
import { MAX_BUFFERED_REPLY_BYTES, type Upstream } from "./forward.js";
import {
  isAbortError,
  jsonRequestHeaders,
  pathOf,
  readBody,
  rebuiltResponseHeaders,
  respondJson,
  respondRejection,
} from "./http-io.js";
import type { CreateAdmission } from "./in-flight-creates.js";
import { daemonFailed, type ProxyRejection } from "./rejection.js";
import { createdId } from "./response-filters.js";

const log = logger.child({ component: "sandbox.proxy" });

/**
 * Bound on the daemon's 201 to a create, `{"Id": …, "Warnings": […]}`. Any
 * other answer is relayed under the bound on every reply read whole.
 */
const MAX_CREATED_REPLY_BYTES = 1024 * 1024;

/**
 * How long a create may take, the daemon's answer and the object's row
 * insert included, before it is answered 502: an unanswered daemon request
 * is aborted, and a container, network or unnamed create's volume whose row
 * is not written in time is removed, while a named create's volume is kept
 * (`volume-writes.ts`). So a wedged create cannot hold a teardown's wait,
 * or a container or network create its admission, for ever, and no create
 * answers 201 for an object the orphan pass removed as rowless: the bound
 * sits inside that pass's 2-minute grace. A container's image is already
 * inspected, so the daemon only lays out the object, which takes well under
 * a second.
 */
const CREATE_DEADLINE_MS = 60_000;

/**
 * Run `fn` with the create's deadline, a signal that aborts once
 * `CREATE_DEADLINE_MS` has passed; the timer is cleared once `fn` settles.
 */
export async function underCreateDeadline<T>(
  fn: (deadline: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error("the create did not finish in time")),
    CREATE_DEADLINE_MS,
  );
  try {
    return await fn(deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** What a create's 201 names: the object's docker id, a container's or network's id or a volume's name. */
export interface CreatedObject {
  dockerId: string;
}

/** A checked container, network or volume create. */
export interface CreateForward<C extends CreatedObject> {
  /** The canonical path with the query keys the daemon reads. */
  path: string;
  /** The body the create policy rebuilt. */
  body: Buffer;
  /**
   * The object a 201's body names, or why the proxy does not accept it,
   * worded to follow "the daemon's answer to the create".
   */
  created(reply: Buffer): Result<C, string>;
  /**
   * Record the object a 201 named, answered at the latest when `cutOff`
   * aborts: a rejection once the record failed or was cut off.
   */
  record(created: C, cutOff: AbortSignal): Promise<Result<void, ProxyRejection>>;
  /**
   * The create's admission, held from its checks to its answer; a volume
   * create's, until its record, and an unnamed create's discard, settle,
   * past a cut-off that answered first.
   */
  admission: CreateAdmission;
}

/** The object a container or network create's 201 names by its 64-character hex `Id`. */
export function createdById(reply: Buffer): Result<CreatedObject, string> {
  const dockerId = createdId(reply);
  return dockerId === null ? err("names no id") : ok({ dockerId });
}

/**
 * What the client gets: the daemon's answer as it came, a rejection in its
 * place, or a 500 for a bug in recording the object.
 */
type CreateAnswer =
  | { kind: "relay"; status: number; headers: http.OutgoingHttpHeaders; body: Buffer }
  | { kind: "reject"; rejection: ProxyRejection }
  | { kind: "internal_error"; message: string };

/**
 * Send the create, cut off once `deadline` (`underCreateDeadline`) aborts;
 * resolves once the object's row is recorded, or the create has failed,
 * and the client answered. A create whose client is gone before it is
 * sent is not sent; one whose client goes after goes on and records its
 * row.
 */
export function forwardCreate<C extends CreatedObject>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstream: Upstream,
  plan: CreateForward<C>,
  deadline: AbortSignal,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (res.destroyed || req.socket.destroyed) {
    resolve();
    return promise;
  }
  let answered = false;
  const answer = (outcome: CreateAnswer) => {
    if (answered) return;
    answered = true;
    // A client that hung up, or a connection teardown destroyed, gets nothing.
    if (!res.headersSent && !res.destroyed) send(res, outcome);
    resolve();
  };
  // Once the daemon has answered, the read of its reply decides the outcome.
  let replied = false;
  const outgoing = http.request(
    {
      socketPath: upstream.socketPath,
      method: "POST",
      path: plan.path,
      headers: jsonRequestHeaders(req, plan.body),
      signal: AbortSignal.any([upstream.signal, deadline]),
    },
    (reply) => {
      replied = true;
      // The row insert is cut off by the deadline, and by the socket's
      // teardown, whose abort reaches the create through `upstream.signal`.
      const cutOff = AbortSignal.any([deadline, upstream.signal]);
      readCreateReply(req, reply, plan, cutOff).then(answer, (cause: unknown) => {
        log.error({ err: cause, path: pathOf(req) }, "recording a created object failed");
        answer({ kind: "internal_error", message: `Cogmo proxy: ${describeError(cause)}` });
      });
    },
  );
  outgoing.on("error", (cause) => {
    if (replied) return;
    if (deadline.aborted) {
      log.warn({ path: pathOf(req) }, "the daemon did not answer a create in time");
    } else if (!isAbortError(cause)) {
      log.warn({ err: cause.message, path: pathOf(req) }, "upstream error");
    }
    answer({
      kind: "reject",
      rejection: daemonFailed(`Cogmo proxy upstream error: ${cause.message}`),
    });
  });
  outgoing.end(plan.body);
  return promise;
}

/**
 * The daemon's answer, once a 201's object has its row. A 201 that cannot
 * be read, or that the proxy does not accept, is `daemon_failed`: the
 * daemon may hold an object nothing can name, which the orphan pass removes
 * once its grace window has passed.
 */
async function readCreateReply<C extends CreatedObject>(
  req: http.IncomingMessage,
  reply: http.IncomingMessage,
  plan: CreateForward<C>,
  cutOff: AbortSignal,
): Promise<CreateAnswer> {
  const status = reply.statusCode ?? 502;
  const maxBytes = status === 201 ? MAX_CREATED_REPLY_BYTES : MAX_BUFFERED_REPLY_BYTES;
  const read = await readBody(reply, maxBytes);
  if (read.isErr()) {
    log.warn({ path: pathOf(req), failure: read.error.kind }, "the daemon's create reply was lost");
    return {
      kind: "reject",
      rejection: daemonFailed("Cogmo proxy: the daemon's answer to the create could not be read"),
    };
  }
  const relayed: CreateAnswer = {
    kind: "relay",
    status,
    headers: rebuiltResponseHeaders(reply.headers, read.value.length),
    body: read.value,
  };
  if (status !== 201) return relayed;
  const accepted = plan.created(read.value);
  if (accepted.isErr()) {
    log.warn(
      { path: pathOf(req), reason: accepted.error },
      "the proxy does not accept the daemon's create reply",
    );
    return {
      kind: "reject",
      rejection: daemonFailed(`Cogmo proxy: the daemon's answer to the create ${accepted.error}`),
    };
  }
  const created = accepted.value;
  plan.admission.named(created.dockerId);
  const recorded = await plan.record(created, cutOff);
  return recorded.match(
    (): CreateAnswer => relayed,
    (rejection): CreateAnswer => ({ kind: "reject", rejection }),
  );
}

function send(res: http.ServerResponse, outcome: CreateAnswer): void {
  match(outcome)
    .with({ kind: "relay" }, ({ status, headers, body }) => {
      res.writeHead(status, headers);
      res.end(body);
    })
    .with({ kind: "reject" }, ({ rejection }) => respondRejection(res, rejection))
    .with({ kind: "internal_error" }, ({ message }) => respondJson(res, 500, { message }))
    .exhaustive();
}
