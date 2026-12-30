/**
 * The Local-Docker backend's per-session egress sockets (design/skills-egress.md →
 * Egress proxy → Session socket): one Unix socket per task,
 * `<socketDir>/egress/<instance>/<task>`, whose acceptor pipes each
 * connection, unparsed, to the Unix socket the session's spec names. Both ids
 * are written short (`shortId`), since a Unix address holds little.
 *
 * The socket's mode is `0666`: connecting takes write permission on it, and a
 * container's uid is not this process's, a rootless daemon mapping it to a
 * subordinate one. The directories above it are `0700`, so no other host user
 * reaches it, while a container does, through a bind mount of the file itself.
 */

import { once } from "node:events";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import * as net from "node:net";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../logger.js";
import { loggableError } from "../util/loggable-error.js";
import { isUuid } from "../util/uuid.js";

const log = logger.child({ component: "sandbox.egress" });

/** Connections one session may hold open; one past it is closed as it is accepted. */
const MAX_CONNECTIONS = 32;

/** What a Unix address holds: 104 bytes on macOS and 108 on Linux, its terminator included. */
const MAX_ADDRESS_BYTES = 104 - 1;
const EGRESS_DIR_NAME = "egress";
/** 36 ** 25 is the first power of 36 past 2 ** 128. */
const SHORT_ID_LENGTH = 25;

/** The longest `socketDir`, in bytes, under which every egress socket has an address. */
export const MAX_EGRESS_SOCKET_DIR_BYTES =
  MAX_ADDRESS_BYTES - `/${EGRESS_DIR_NAME}/`.length - 2 * SHORT_ID_LENGTH - 1;

/** One session's socket, which its `create` got. */
export interface EgressSocket {
  readonly path: string;
  isListening(): boolean;
  /** `listener` runs once if the acceptor ends other than through a close. */
  onLost(listener: () => void): void;
  /** Close the acceptor with its connections, then remove the file. Idempotent. */
  close(): Promise<void>;
}

/** Why a task gets no socket. */
export type EgressSocketError =
  | { kind: "bind_failed"; error: unknown }
  /** Every socket was closed, or this one ended, before it could be handed out. */
  | { kind: "closed" };

/** The egress sockets of one sandbox client, all under its instance's directory. */
export class EgressSockets {
  #dir: string;
  /** Each task's socket, from before it binds until its close has finished. */
  #sockets = new Map<string, Acceptor>();
  #closed = false;

  constructor(opts: { socketDir: string; instanceId: string }) {
    this.#dir = egressInstanceDir(opts.socketDir, opts.instanceId);
  }

  /**
   * The task's socket, listening once this resolves. A task that has one
   * already is the caller's bug, and rejects.
   */
  async open(taskId: string, targetPath: string): Promise<Result<EgressSocket, EgressSocketError>> {
    if (this.#closed) return err({ kind: "closed" });
    if (!isUuid(taskId)) throw new Error("an egress socket's task id must be a UUID");
    if (this.#sockets.has(taskId)) throw new Error(`task ${taskId} already has an egress socket`);
    const acceptor = new Acceptor(join(this.#dir, shortId(taskId)), targetPath);
    this.#sockets.set(taskId, acceptor);
    const close = (): Promise<void> => this.#close(taskId, acceptor);
    try {
      await acceptor.bound;
    } catch (error) {
      await close();
      return err({ kind: "bind_failed", error });
    }
    if (!acceptor.isListening()) {
      await close();
      return err({ kind: "closed" });
    }
    return ok({
      path: acceptor.path,
      isListening: () => acceptor.isListening(),
      onLost: (listener) => acceptor.onLost(listener),
      close,
    });
  }

  /** The socket the task has now, if any: closing it leaves one opened later alone. */
  current(taskId: string): Pick<EgressSocket, "close"> | null {
    const acceptor = this.#sockets.get(taskId);
    return acceptor === undefined ? null : { close: () => this.#close(taskId, acceptor) };
  }

  /** Close every socket, remove the instance's directory and open no more. */
  async closeAll(): Promise<void> {
    this.#closed = true;
    // A close fails only on its file, which goes with the directory.
    await Promise.allSettled(
      [...this.#sockets].map(([taskId, acceptor]) => this.#close(taskId, acceptor)),
    );
    await rm(this.#dir, { recursive: true, force: true });
  }

  async #close(taskId: string, acceptor: Acceptor): Promise<void> {
    try {
      await acceptor.close();
    } finally {
      if (this.#sockets.get(taskId) === acceptor) this.#sockets.delete(taskId);
    }
  }
}

type AcceptorState =
  | { kind: "binding" }
  | { kind: "listening" }
  /** The listener ended or failed by itself; the session is to be torn down. */
  | { kind: "lost" }
  | { kind: "closing"; done: Promise<void> };

class Acceptor {
  readonly path: string;
  /** Resolves once the socket listens with its mode set. */
  readonly bound: Promise<void>;
  #targetPath: string;
  #server: net.Server;
  #state: AcceptorState = { kind: "binding" };
  /** Both ends of every open connection. */
  #ends = new Set<net.Socket>();
  #lostListeners: Array<() => void> = [];

  constructor(path: string, targetPath: string) {
    this.path = path;
    this.#targetPath = targetPath;
    this.#server = net.createServer((client) => this.#relay(client));
    this.#server.maxConnections = MAX_CONNECTIONS;
    this.#server.on("error", (e) => this.#lose(e));
    this.#server.on("close", () => this.#lose(undefined));
    this.bound = this.#bind();
  }

  isListening(): boolean {
    // A server that is closing ends its listener before its `close` event.
    return this.#state.kind === "listening" && this.#server.listening;
  }

  onLost(listener: () => void): void {
    this.#lostListeners.push(listener);
  }

  close(): Promise<void> {
    return match(this.#state)
      .with({ kind: "closing" }, ({ done }) => done)
      .with({ kind: P.union("binding", "listening", "lost") }, () => {
        const done = this.#end();
        this.#state = { kind: "closing", done };
        return done;
      })
      .exhaustive();
  }

  async #bind(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    this.#server.listen(this.path);
    await once(this.#server, "listening");
    await chmod(this.path, 0o666);
    if (this.#state.kind === "binding") this.#state = { kind: "listening" };
  }

  async #end(): Promise<void> {
    // A bind under way finishes first, so that there is a listener to close.
    const wasBound = await this.bound.then(
      () => true,
      () => false,
    );
    // The callback runs for a server that is not listening too.
    const closed = new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#cutConnections();
    await closed;
    // Closing the listener unlinks its file; a file a failed bind met is not this acceptor's.
    if (wasBound) await rm(this.path, { force: true });
  }

  /** The listener ended or failed: expected while it closes, and `bound`'s to report while it binds. */
  #lose(error: Error | undefined): void {
    match(this.#state)
      .with({ kind: P.union("binding", "lost", "closing") }, () => undefined)
      .with({ kind: "listening" }, () => {
        this.#state = { kind: "lost" };
        log.error(
          { path: this.path, ...(error && { err: loggableError(error) }) },
          "an egress socket's acceptor ended while its session lives",
        );
        this.#server.close();
        this.#cutConnections();
        for (const listener of this.#lostListeners) listener();
      })
      .exhaustive();
  }

  #cutConnections(): void {
    for (const end of this.#ends) end.destroy();
  }

  /**
   * Pipe a connection both ways, each side held back by the other. What the
   * target sent before it closed still reaches the client. A client that
   * closed, its write side alone included, ends the target's side at once, so
   * the target never has more connections than the cap.
   */
  #relay(client: net.Socket): void {
    const target = net.connect({ path: this.#targetPath });
    for (const end of [client, target]) {
      this.#ends.add(end);
      // `close` follows, and ends the other side.
      end.on("error", (e) => log.debug({ err: loggableError(e) }, "egress connection failed"));
      end.once("close", () => this.#ends.delete(end));
    }
    client.once("close", () => target.destroy());
    target.once("close", () => client.destroySoon());
    client.pipe(target);
    target.pipe(client);
  }
}

/** The instances with a directory of egress sockets under `socketDir`. */
export async function listEgressSocketInstances(socketDir: string): Promise<string[]> {
  try {
    return (await readdir(egressDir(socketDir)))
      .map(uuidOfShortId)
      .filter((instanceId) => instanceId !== null);
  } catch (e) {
    // No session has asked for a socket here.
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
    throw e;
  }
}

/** Remove a closed instance's directory of egress sockets, if it has one. */
export async function removeEgressSocketInstance(
  socketDir: string,
  instanceId: string,
): Promise<void> {
  await rm(egressInstanceDir(socketDir, instanceId), { recursive: true, force: true });
}

function egressDir(socketDir: string): string {
  return join(socketDir, EGRESS_DIR_NAME);
}

/** Where an instance's egress sockets are. */
export function egressInstanceDir(socketDir: string, instanceId: string): string {
  return join(egressDir(socketDir), shortId(instanceId));
}

/**
 * A UUID's 128 bits in base 36, at one length: 25 characters for 36, in one
 * case, so that a file system that folds case keeps two ids apart.
 */
function shortId(uuid: string): string {
  return BigInt(`0x${uuid.replaceAll("-", "")}`)
    .toString(36)
    .padStart(SHORT_ID_LENGTH, "0");
}

/** The UUID `shortId` wrote as `name`, or null for any other name. */
function uuidOfShortId(name: string): string | null {
  if (!/^[0-9a-z]+$/.test(name) || name.length !== SHORT_ID_LENGTH) return null;
  const bits = [...name].reduce((sum, digit) => sum * 36n + BigInt(Number.parseInt(digit, 36)), 0n);
  const hex = bits.toString(16).padStart(32, "0");
  const uuid = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  return isUuid(uuid) ? uuid : null;
}
