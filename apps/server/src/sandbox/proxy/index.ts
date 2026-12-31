import { mkdir } from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import type { Result } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import { logger } from "../../logger.js";
import { describeError } from "../../util/describe-error.js";
import { AdmittedResourceLimitsSchema } from "../types.js";
import type { VolumeNameLock } from "../volume-name-lock.js";
import { planContainerCreate } from "./child-plan.js";
import { childWrites } from "./child-writes.js";
import { forwardCreate, underCreateDeadline } from "./create-forward.js";
import {
  daemonLookups,
  fetchDaemonInfo,
  fetchHostPlatform,
  refLookups,
  type SharedRead,
  sharedUntilFailure,
} from "./daemon-lookups.js";
import { forward, respondInternalError, type Upstream } from "./forward.js";
import {
  atHeaderLimit,
  boundedSignal,
  isAbortError,
  MAX_BUFFERED_BODY_BYTES,
  MAX_HEADERS,
  pathOf,
  readBody,
  respondJson,
  respondRejection,
  writeRawRejectionAndDestroy,
} from "./http-io.js";
import { planNetworkCreate } from "./network-plan.js";
import { networkWrites } from "./network-writes.js";
import { PendingDiscards } from "./pending-discards.js";
import {
  planRequest,
  planStream,
  type RequestContext,
  type StreamContext,
  streamForward,
} from "./plan.js";
import { type ProxyRejection, unavailable } from "./rejection.js";
import { classify } from "./router.js";
import { type NotServing, type TaskSocket, TaskSockets, trackerOf } from "./task-sockets.js";
import type {
  ChildContainers,
  ContainerRows,
  HostPlatform,
  ProxyOptions,
  TaskAnchor,
  TaskNetworks,
  TaskScope,
  TaskVolumes,
} from "./types.js";
import { handleUpgrade, type UpgradeConnection } from "./upgrade.js";
import { planVolumeCreate, planVolumeRoute, type VolumePlanned } from "./volume-plan.js";
import { volumeWrites } from "./volume-writes.js";

export type { NotServing } from "./task-sockets.js";
export type {
  ChildContainers,
  ChildExitCause,
  ChildRecord,
  ChildStartOutcome,
  ContainerRows,
  NetworkRecord,
  ProxyOptions,
  RecordFailed,
  StoreFailed,
  TaskContainerRow,
  TaskNetworkRow,
  TaskNetworks,
  TaskScope,
  TaskVolumeRow,
  TaskVolumes,
  VolumeRecord,
  VolumeRecordFailed,
} from "./types.js";

const log = logger.child({ component: "sandbox.proxy" });

const DEFAULT_HOST_DOCKER_SOCKET = "/var/run/docker.sock";

/**
 * Per-connection tag — set as a task socket accepts the connection: the
 * socket, whose state its handlers read on each request. An `anchorTask`
 * mid-flight (once the supervisor has the task container's row) takes
 * effect without re-binding the socket, and once the socket's
 * teardown has begun its connections stay `unavailable`, even when the
 * task registers again on a new socket.
 */
interface ConnectionTask {
  task: TaskSocket;
  /**
   * The responses the HTTP server holds open on this connection. A parser
   * error after a request that is still being answered cannot be answered
   * itself without overtaking that answer.
   */
  openResponses: Set<http.ServerResponse>;
}

const CONNECTION_TASK = new WeakMap<net.Socket, ConnectionTask>();

/**
 * Unix-socket Docker daemon proxy. Listens on multiple per-task socket
 * paths simultaneously; each task gets its own private socket so the socket
 * path itself is the identity. Each request is classified against the
 * route table, checked (ownership of the container or exec it names, or a
 * body policy) and forwarded to the host `/var/run/docker.sock` under the
 * canonical path it was classified by; an upgrade on a stream endpoint
 * gets raw bidirectional piping once its checks pass and the daemon has
 * switched (`upgrade.ts`). The supervisor allocates a task's socket on
 * `create` and binds it into the task container at `/var/run/docker.sock`.
 *
 * Single Node `http.Server` handles all parsed HTTP traffic; a tiny
 * `net.Server` per task socket tags each accepted connection with its
 * `TaskScope` and hands it to the shared HTTP server via `connection`.
 */
export class CogmoSocketProxy {
  #hostDockerSocket: string;
  /** Shared HTTP server that processes parsed requests from any task socket. */
  #httpServer: http.Server;
  /** The per-task sockets, whose lifecycle `task-sockets.ts` owns. */
  #sockets: TaskSockets;
  /** Ends the shared daemon reads below on `close`. */
  #lookups = new AbortController();
  /**
   * The daemon's Os/Arch, read once it is first needed, concurrent creates
   * sharing the read: the host's platform cannot change while this process
   * runs. A failed read is retried by the next create that names a platform.
   */
  #hostPlatform: SharedRead<HostPlatform>;
  /**
   * Whether the daemon runs rootless, read once a create first publishes a
   * port: the daemon behind a socket path keeps its mode, since a rootless
   * one listens on its own user's socket. A failed read is retried.
   */
  #rootless: SharedRead<boolean>;
  #containerRows: ContainerRows;
  #children: ChildContainers;
  #networks: TaskNetworks;
  #volumes: TaskVolumes;
  /** The process's volume name lock, shared with the reaper. */
  #volumeLock: VolumeNameLock;
  /** Unnamed volume creates whose discard is pending, across every task socket. */
  #pendingDiscards = new PendingDiscards();
  #skillsDepsVolume: string;

  private constructor(opts: ProxyOptions) {
    this.#hostDockerSocket = opts.hostDockerSocket ?? DEFAULT_HOST_DOCKER_SOCKET;
    this.#sockets = new TaskSockets({
      socketDir: opts.socketDir,
      onConnection: (socket, task) => {
        CONNECTION_TASK.set(socket, { task, openResponses: new Set() });
        this.#httpServer.emit("connection", socket);
      },
    });
    this.#containerRows = opts.containerRows;
    this.#children = opts.childContainers;
    this.#networks = opts.taskNetworks;
    this.#volumes = opts.taskVolumes;
    this.#volumeLock = opts.volumeNameLock;
    this.#skillsDepsVolume = opts.skillsDepsVolume;
    const socketPath = this.#hostDockerSocket;
    const { signal } = this.#lookups;
    this.#hostPlatform = sharedUntilFailure(() => fetchHostPlatform(socketPath, signal));
    this.#rootless = sharedUntilFailure(async () =>
      (await fetchDaemonInfo(socketPath, signal)).map(({ rootless }) => rootless),
    );
    this.#httpServer = http.createServer();
    this.#httpServer.maxHeadersCount = MAX_HEADERS;
    this.#httpServer.on("request", (req, res) => this.#handleRequest(req, res));
    // The upgrade's socket is the connection itself, or, while its body is
    // still arriving, Node's wrapper around it that holds back the bytes
    // after the body.
    this.#httpServer.on("upgrade", (req, socket, head) =>
      handleUpgrade(req, socket, head, this.#upgradeConnection(req)),
    );
    this.#httpServer.on("clientError", (err, socket) => {
      // Node's parser fails a request past `maxHeadersCount` headers, or
      // past 16 KiB of them, before there is a request to classify; it is
      // logged as a refused request is, and answered 431 as Node's own
      // handler would, unless an earlier request on the connection is still
      // being answered, when the connection is closed instead.
      if ("code" in err && err.code === "HPE_HEADER_OVERFLOW") {
        const rejection: ProxyRejection = { kind: "headers_too_large", limit: MAX_HEADERS };
        const connection = socket instanceof net.Socket ? CONNECTION_TASK.get(socket) : undefined;
        log.info({ taskId: connection?.task.taskId, rejection }, "proxy request rejected");
        if (connection !== undefined && connection.openResponses.size > 0) {
          socket.destroy();
          return;
        }
        writeRawRejectionAndDestroy(socket, rejection);
        return;
      }
      if (!isAbortError(err)) log.warn({ err: err.message }, "proxy http clientError");
      socket.destroy();
    });
  }

  static async create(opts: ProxyOptions): Promise<CogmoSocketProxy> {
    await mkdir(opts.socketDir, { recursive: true, mode: 0o700 });
    return new CogmoSocketProxy(opts);
  }

  /**
   * Upsert a task scope, returning the socket path the supervisor mounts
   * into the task container at `/var/run/docker.sock`. A task with no live
   * registration gets a socket of its own, bound before this resolves; an
   * upsert of a live one replaces its scope, without disrupting connections
   * in flight, and keeps its path, and its anchor unless `scope` names one.
   * Rejects if the scope's resource limits fail `AdmittedResourceLimitsSchema`,
   * which keeps every nano-CPU count the policy derives a safe integer and
   * at least 1; if
   * the socket can't be bound; and when `unregisterTask` or `close` runs
   * before the bind completes.
   */
  async registerTask(scope: TaskScope): Promise<string> {
    const limits = AdmittedResourceLimitsSchema.safeParse(scope.resourceLimits);
    if (!limits.success) {
      throw new Error(
        `task ${scope.taskId} has invalid resource limits: ${z.prettifyError(limits.error)}`,
      );
    }
    // The checked copy: a caller changing its scope afterwards can't move
    // the limit outside the range the policy's arithmetic relies on.
    return this.#sockets.register({ ...scope, resourceLimits: limits.data });
  }

  /**
   * Set the anchor of the registration `registerTask` answered `socketPath`
   * for, once the supervisor has the task container's row, keeping that
   * path. `not_serving` when the registration was torn down meanwhile, even
   * if the task has registered again since: no socket is opened, since
   * nothing would mount or unregister it.
   */
  anchorTask(taskId: string, socketPath: string, anchor: TaskAnchor): Result<void, NotServing> {
    return this.#sockets.anchor(taskId, socketPath, anchor);
  }

  /**
   * Close and remove a task's socket, ending every connection made through
   * it, in the teardown order of design/sandbox.md → Proxy Design → Teardown
   * order: the creates admitted on it have settled, or 30 seconds have
   * passed, before this resolves and the cascade after it lists the task's
   * rows. A call for a task already being torn down, by an earlier call or
   * by `close`, joins that teardown. Idempotent.
   */
  unregisterTask(taskId: string): Promise<void> {
    return this.#sockets.unregister(taskId);
  }

  /**
   * Release the registration `registerTask` answered `socketPath` for, as
   * `unregisterTask` would, if it still serves the task; a registration
   * torn down already, or replaced by a newer one, is left as it is. A
   * failed `create` releases this way, so it never tears down a newer
   * create's socket.
   */
  releaseTask(taskId: string, socketPath: string): Promise<void> {
    return this.#sockets.release(taskId, socketPath);
  }

  /**
   * Tear down every task socket at once, aborting every create in flight
   * with no wait for it, and then the shared HTTP server.
   */
  async close(): Promise<void> {
    this.#lookups.abort(new Error("proxy is closed"));
    await this.#sockets.closeAll();
    await new Promise<void>((resolve) => this.#httpServer.close(() => resolve()));
  }

  // ── HTTP request dispatch ────────────────────────────────────────────────

  #handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const connection = CONNECTION_TASK.get(req.socket);
    if (connection === undefined) {
      // No task tag — the connection didn't come through a task socket.
      respondJson(res, 500, { message: "Cogmo proxy: connection has no task scope" });
      return;
    }
    connection.openResponses.add(res);
    res.once("close", () => connection.openResponses.delete(res));
    match(connection.task.state)
      .with({ kind: "serving" }, ({ scope }) => this.#handleServed(req, res, connection, scope))
      // The socket is being torn down; nothing is forwarded from here on.
      .with({ kind: "retiring" }, () =>
        this.#reject(req, res, connection.task.taskId, unavailable("the task is being torn down")),
      )
      .exhaustive();
  }

  #handleServed(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    connection: ConnectionTask,
    scope: TaskScope,
  ): void {
    if (atHeaderLimit(req)) {
      this.#reject(req, res, scope.taskId, { kind: "headers_too_large", limit: MAX_HEADERS });
      return;
    }
    const classified = classify(req.method ?? "GET", req.url ?? "/");
    log.debug(
      { taskId: scope.taskId, method: req.method, path: pathOf(req), route: classified.kind },
      "proxy request",
    );
    const upstream = this.#upstream(connection);
    match(classified)
      .with({ kind: "reject" }, ({ rejection }) => this.#reject(req, res, scope.taskId, rejection))
      .with({ kind: "request" }, ({ route, query }) =>
        this.#serve(req, res, scope, upstream.signal, async () =>
          (await planRequest(route, query, this.#requestContext(req, res, scope, connection))).map(
            (plan) => () => forward(req, res, upstream, plan),
          ),
        ),
      )
      .with({ kind: "volume" }, ({ route, query }) =>
        this.#serve(req, res, scope, upstream.signal, async () =>
          (
            await planVolumeRoute(route, query, this.#requestContext(req, res, scope, connection))
          ).map((planned) => () => answerVolume(res, planned)),
        ),
      )
      .with({ kind: "stream" }, ({ route, query }) =>
        this.#serve(req, res, scope, upstream.signal, async () =>
          (await planStream(route, query, this.#streamContext(connection, scope))).map(
            (path) => () => forward(req, res, upstream, streamForward(path)),
          ),
        ),
      )
      .with({ kind: "create" }, ({ object, versionPrefix, query }) => {
        // Admitted once its checks pass, and bound from there to neither the
        // client nor the task's connections: teardown waits for it, then
        // aborts it with its tracker's signal.
        const creating: Upstream = {
          socketPath: this.#hostDockerSocket,
          signal: trackerOf(connection.task, object).signal,
        };
        const ctx = this.#requestContext(req, res, scope, connection);
        this.#serve(req, res, scope, upstream.signal, async () =>
          match(object)
            .with("network", async () =>
              (await planNetworkCreate(versionPrefix, query, ctx)).map(
                (plan) => () =>
                  plan.admission.run(() =>
                    underCreateDeadline((deadline) =>
                      forwardCreate(req, res, creating, plan, deadline),
                    ),
                  ),
              ),
            )
            // A container create is sent by its plan, under the name locks of the volumes it mounts.
            .with("container", async () =>
              (await planContainerCreate(versionPrefix, query, ctx)).map(() => () => undefined),
            )
            // A volume create is sent by its plan, under its name's lock.
            .with("volume", async () =>
              (await planVolumeCreate(versionPrefix, query, ctx)).map(
                (planned) => () => answerVolume(res, planned),
              ),
            )
            .exhaustive(),
        );
      })
      .exhaustive();
  }

  /**
   * Run a request's checks, then its forward; a rejection is answered here.
   * A throw, from the checks or the forward, is a bug, logged and answered
   * 500.
   */
  #serve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    scope: TaskScope,
    signal: AbortSignal,
    plan: () => Promise<Result<() => void | Promise<void>, ProxyRejection>>,
  ): void {
    plan()
      .then((planned) =>
        planned.match(
          (send) => send(),
          (rejection) => this.#reject(req, res, scope.taskId, rejection),
        ),
      )
      .catch((cause: unknown) => {
        // The task's abort can surface anywhere in the checks: teardown, not a fault.
        if (!signal.aborted) {
          log.error(
            { err: cause, taskId: scope.taskId, path: pathOf(req) },
            "proxy request failed",
          );
        }
        respondInternalError(res, `Cogmo proxy: ${describeError(cause)}`);
      });
  }

  #reject(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    taskId: string,
    rejection: ProxyRejection,
  ): void {
    log.info({ taskId, path: pathOf(req), rejection }, "proxy request rejected");
    respondRejection(res, rejection);
    // Drain the body so Node can free the parser state.
    req.resume();
  }

  /** The connection an upgrade arrived on, or `undefined` for one with no task tag. */
  #upgradeConnection(req: http.IncomingMessage): UpgradeConnection | undefined {
    const connection = CONNECTION_TASK.get(req.socket);
    if (connection === undefined) return undefined;
    return {
      taskId: connection.task.taskId,
      state: connection.task.state,
      answering: connection.openResponses.size > 0,
      upstream: this.#upstream(connection),
      streamContext: (scope) => this.#streamContext(connection, scope),
    };
  }

  #upstream(connection: ConnectionTask): Upstream {
    return { socketPath: this.#hostDockerSocket, signal: connection.task.signal };
  }

  #streamContext(connection: ConnectionTask, scope: TaskScope): StreamContext {
    const { taskId } = connection.task;
    return {
      taskRows: () =>
        this.#containerRows.forTask(taskId).mapErr(({ cause }): ProxyRejection => {
          log.warn({ err: cause, taskId }, "proxy ownership read failed");
          return unavailable("the ownership read failed");
        }),
      anchor: scope.anchor,
      refs: refLookups(this.#upstream(connection)),
      execIds: connection.task.execIds,
    };
  }

  #requestContext(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    scope: TaskScope,
    connection: ConnectionTask,
  ): RequestContext {
    const { task } = connection;
    let requestSignal: AbortSignal | undefined;
    return {
      ...this.#streamContext(connection, scope),
      scope,
      createLookups: daemonLookups({
        socketPath: this.#hostDockerSocket,
        signal: connection.task.signal,
        hostPlatform: this.#hostPlatform.read,
        rootless: this.#rootless.read,
      }),
      readBody: () => readBody(req, MAX_BUFFERED_BODY_BYTES),
      recordExec: (execId) => connection.task.execIds.add(execId),
      // Admitted on this socket; counted across every socket of the task.
      creates: {
        admit: (name) => connection.task.creates.admit(name),
        admitting: () => connection.task.creates.admitting(),
        admittedBeyond: (counted) =>
          this.#sockets.admittedBeyond(scope.taskId, "container", counted),
      },
      networkCreates: {
        admit: (name) => connection.task.networkCreates.admit(name),
        admitting: () => connection.task.networkCreates.admitting(),
        admittedBeyond: (counted) => this.#sockets.admittedBeyond(scope.taskId, "network", counted),
      },
      volumeCreates: {
        admit: (name) => task.volumeCreates.admit(name),
        admitting: () => task.volumeCreates.admitting(),
        admittedBeyond: (counted) => this.#sockets.admittedBeyond(scope.taskId, "volume", counted),
      },
      volumesCreating: () => this.#sockets.admittedNames(scope.taskId, "volume"),
      volumeLock: this.#volumeLock,
      skillsDepsVolume: this.#skillsDepsVolume,
      // Built on first read, by a plan that waits for a volume name's lock, so
      // other routes add no listener.
      get requestSignal() {
        requestSignal ??= AbortSignal.any([task.signal, clientGone(req, res)]);
        return requestSignal;
      },
      send: async (plan, timeoutMs) => {
        const bounded = boundedSignal(task.signal, timeoutMs);
        try {
          await forward(
            req,
            res,
            { socketPath: this.#hostDockerSocket, signal: bounded.signal },
            plan,
          );
        } finally {
          bounded.clear();
        }
      },
      sendContainerCreate: (plan) =>
        underCreateDeadline((deadline) =>
          forwardCreate(
            req,
            res,
            { socketPath: this.#hostDockerSocket, signal: task.creates.signal },
            plan,
            deadline,
          ),
        ),
      sendCreate: (plan) =>
        underCreateDeadline((deadline) =>
          forwardCreate(
            req,
            res,
            { socketPath: this.#hostDockerSocket, signal: task.volumeCreates.signal },
            plan,
            deadline,
          ),
        ),
      ...childWrites(this.#children, scope.taskId, connection.task.signal),
      ...networkWrites(this.#networks, scope, connection.task.signal),
      ...volumeWrites(
        {
          volumes: this.#volumes,
          volumeLock: this.#volumeLock,
          pendingDiscards: this.#pendingDiscards,
        },
        scope,
      ),
    };
  }
}

/** Aborts once the request's client has gone before its answer was complete. */
function clientGone(req: http.IncomingMessage, res: http.ServerResponse): AbortSignal {
  const gone = new AbortController();
  if (res.destroyed || req.socket.destroyed) gone.abort();
  else {
    res.once("close", () => {
      if (!res.writableFinished) gone.abort();
    });
  }
  return gone.signal;
}

/** A volume request's answer once its plan ran: the inspect it checked, or nothing, as its plan sent it. */
function answerVolume(res: http.ServerResponse, planned: VolumePlanned): void {
  match(planned)
    .with({ kind: "sent" }, () => undefined)
    .with({ kind: "inspected" }, ({ inspect }) => {
      if (!res.destroyed) respondJson(res, 200, inspect);
    })
    .exhaustive();
}
