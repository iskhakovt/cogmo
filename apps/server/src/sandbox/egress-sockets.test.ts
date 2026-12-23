import { once } from "node:events";
import { access, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import * as net from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { spyOnServers } from "../test/listening-servers.js";
import {
  type EgressSocket,
  EgressSockets,
  egressInstanceDir,
  listEgressSocketInstances,
  MAX_EGRESS_SOCKET_DIR_BYTES,
  removeEgressSocketInstance,
} from "./egress-sockets.js";

const INSTANCE = "019d0000-0000-7000-8000-0000000000a1";
const TASK = "019d0000-0000-7000-8000-0000000000b1";
/** The two ids in base 36, as the path spells them. */
const SHORT_INSTANCE = "03fs4dt8bo4zg00t49neeon1d";
const SHORT_TASK = "03fs4dt8bo4zg00t49neeon1t";

let socketDir: string;
let targetPath: string;
let sockets: EgressSockets;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  // Not under `tmpdir()`: the socket's path has to fit a Unix address.
  socketDir = await mkdtemp("/tmp/cogmo-eg-");
  targetPath = join(socketDir, "target.sock");
  sockets = new EgressSockets({ socketDir, instanceId: INSTANCE });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
  await sockets.closeAll();
  await rm(socketDir, { recursive: true, force: true });
});

/** A server on the target path; `onConnection` gets each connection the acceptor opens. */
async function startTarget(
  onConnection: (socket: net.Socket) => void,
  options: net.ServerOpts = {},
): Promise<void> {
  const accepted = new Set<net.Socket>();
  const server = net.createServer(options, (socket) => {
    accepted.add(socket);
    socket.on("error", () => undefined);
    onConnection(socket);
  });
  server.listen(targetPath);
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of accepted) socket.destroy();
    server.close();
  });
}

function connect(path: string): net.Socket {
  const socket = net.connect(path);
  socket.on("error", () => undefined);
  cleanups.push(() => socket.destroy());
  return socket;
}

/** Everything the socket receives until its other side ends it. */
async function readAll(socket: net.Socket): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of socket) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Open the task's socket, which works. */
async function openSocket(): Promise<EgressSocket> {
  return (await sockets.open(TASK, targetPath))._unsafeUnwrap();
}

/** Open the task's socket, and hand back the acceptor's own server with it. */
async function openWithServer(): Promise<{ socket: EgressSocket; server: net.Server }> {
  const servers = spyOnServers();
  const socket = await openSocket();
  return { socket, server: expectDefined(servers()[0], "the acceptor's server") };
}

describe("a connection", () => {
  it("never reaches a TCP port, whatever the target's name", async () => {
    const reached = vi.fn();
    const tcp = net.createServer(reached).listen(0, "127.0.0.1");
    await once(tcp, "listening");
    cleanups.push(() => tcp.close());
    const address = tcp.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    targetPath = String(address.port);
    const { path } = await openSocket();

    expect(await readAll(connect(path))).toHaveLength(0);
    expect(reached).not.toHaveBeenCalled();
  });

  it("is piped to the target and back, unchanged", async () => {
    await startTarget((socket) => socket.pipe(socket));
    const { path } = await openSocket();
    const sent = Buffer.alloc(2 * 1024 * 1024, "0123456789abcdef");

    const client = connect(path);
    client.write(sent);
    let received = 0;
    const chunks: Buffer[] = [];
    client.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
    });

    await vi.waitFor(() => expect(received).toBe(sent.length), { timeout: 5_000 });
    expect(Buffer.concat(chunks).equals(sent)).toBe(true);
  });

  it("ends for the client once the target closes, with all the target sent, however slowly it reads", async () => {
    await startTarget((socket) => {
      socket.once("data", (size) => socket.end(Buffer.alloc(Number(size))));
    });
    const { path } = await openSocket();
    // Around what the kernel buffers, where the acceptor holds the answer's tail as the target closes.
    const sizes = Array.from({ length: 12 }, (_, i) => (160 + i * 20) * 1024);

    const received = await Promise.all(
      sizes.map(async (size) => {
        const client = connect(path);
        client.write(String(size));
        await new Promise((resolve) => setTimeout(resolve, 200));
        return (await readAll(client)).length;
      }),
    );

    expect(received).toEqual(sizes);
  });

  it("is cut for the target once the client closes, though the target goes on sending", async () => {
    const targets: net.Socket[] = [];
    await startTarget(
      (socket) => {
        targets.push(socket.resume());
        const sending = setInterval(() => socket.write("more"), 10);
        socket.once("close", () => clearInterval(sending));
      },
      { allowHalfOpen: true },
    );
    const { path } = await openSocket();
    const client = connect(path);
    await once(client, "data");

    client.destroy();

    await vi.waitFor(() => expect(targets[0]?.destroyed).toBe(true));
  });

  it("ends when nothing listens on the target, and the acceptor serves the next one", async () => {
    const { path } = await openSocket();
    expect(await readAll(connect(path))).toHaveLength(0);

    await startTarget((socket) => socket.end("up"));

    expect((await readAll(connect(path))).toString()).toBe("up");
  });

  it("holds the client back while the target does not read", async () => {
    await startTarget((socket) => socket.pause());
    const { path } = await openSocket();
    const client = connect(path);
    let flushed = 0;
    const chunk = Buffer.alloc(256 * 1024);
    for (let i = 0; i < 128; i++) client.write(chunk, () => (flushed += chunk.length));

    // It stops taking bytes: the same count over 300 ms.
    await vi.waitFor(
      async () => {
        const before = flushed;
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(flushed).toBe(before);
      },
      { timeout: 5_000 },
    );
    expect(flushed).toBeLessThan(4 * 1024 * 1024);
  });

  it("past the 32nd is closed, until one of them ends", async () => {
    await startTarget((socket) => socket.write("hi"));
    const { path } = await openSocket();
    const held = Array.from({ length: 32 }, () => connect(path));
    await Promise.all(held.map((socket) => once(socket, "data")));

    expect(await readAll(connect(path))).toHaveLength(0);

    held[0]?.destroy();
    await vi.waitFor(async () => {
      const next = connect(path);
      const [first] = await Promise.race([once(next, "data"), once(next, "close")]);
      expect(String(first)).toBe("hi");
    });
  });
});

describe("open", () => {
  it("lets any uid connect to the socket, and only this user reach it on the host", async () => {
    const { path } = await openSocket();

    expect(path).toBe(join(socketDir, "egress", SHORT_INSTANCE, SHORT_TASK));
    const modeOf = async (p: string) => (await stat(p)).mode & 0o777;
    expect(await modeOf(path)).toBe(0o666);
    expect(await modeOf(join(socketDir, "egress", SHORT_INSTANCE))).toBe(0o700);
    expect(await modeOf(join(socketDir, "egress"))).toBe(0o700);
  });

  it("binds under a directory as long as the limit allows", async () => {
    const base = await mkdtemp("/tmp/cogmo-eg-");
    cleanups.push(() => void rm(base, { recursive: true, force: true }));
    const longest = join(base, "d".repeat(MAX_EGRESS_SOCKET_DIR_BYTES - base.length - 1));
    const long = new EgressSockets({ socketDir: longest, instanceId: INSTANCE });

    const { path } = (await long.open(TASK, targetPath))._unsafeUnwrap();

    // 104 bytes on macOS, its terminator included.
    expect(Buffer.byteLength(path)).toBe(103);
    await startTarget((socket) => socket.end("up"));
    expect((await readAll(connect(path))).toString()).toBe("up");
    await long.closeAll();
  });

  it("refuses a second socket for a task, leaving the first serving", async () => {
    await startTarget((socket) => socket.end("first"));
    const { path } = await openSocket();

    await expect(sockets.open(TASK, targetPath)).rejects.toThrow("already has an egress socket");
    expect((await readAll(connect(path))).toString()).toBe("first");
  });

  it("refuses a task id that is not a UUID", async () => {
    await expect(sockets.open("../../escape", targetPath)).rejects.toThrow("must be a UUID");
  });

  it("fails when the socket cannot be bound, and holds nothing for the task", async () => {
    const taken = join(socketDir, "egress", SHORT_INSTANCE, SHORT_TASK);
    await mkdir(taken, { recursive: true });
    expect((await sockets.open(TASK, targetPath))._unsafeUnwrapErr()).toMatchObject({
      kind: "bind_failed",
      error: { code: "EADDRINUSE" },
    });
    await rm(taken, { recursive: true });

    expect((await openSocket()).isListening()).toBe(true);
  });

  it("fails when every socket is closed during the bind, and from then on", async () => {
    const opening = sockets.open(TASK, targetPath);
    await sockets.closeAll();

    expect((await opening)._unsafeUnwrapErr()).toEqual({ kind: "closed" });
    expect((await sockets.open(TASK, targetPath))._unsafeUnwrapErr()).toEqual({ kind: "closed" });
    await expect(access(join(socketDir, "egress", SHORT_INSTANCE))).rejects.toThrow("ENOENT");
  });
});

describe("close", () => {
  it("cuts the connections and removes the file, and is no loss", async () => {
    await startTarget((socket) => socket.write("hi"));
    const socket = await openSocket();
    const lost = vi.fn();
    socket.onLost(lost);
    const client = connect(socket.path);
    await once(client, "data");

    await Promise.all([sockets.current(TASK)?.close(), socket.close()]);

    await vi.waitFor(() => expect(client.destroyed).toBe(true));
    await expect(access(socket.path)).rejects.toThrow("ENOENT");
    expect(socket.isListening()).toBe(false);
    expect(lost).not.toHaveBeenCalled();
  });

  it("frees the task for another socket, which a late close of the first leaves alone", async () => {
    const first = await openSocket();
    const current = sockets.current(TASK);
    await first.close();
    const second = await openSocket();

    await first.close();
    await current?.close();

    expect(second.isListening()).toBe(true);
    await access(second.path);
    await sockets.current(TASK)?.close();
    expect(second.isListening()).toBe(false);
    expect(sockets.current(TASK)).toBeNull();
  });

  it("of every socket removes the instance's directory and no other's", async () => {
    const other = join(socketDir, "egress", "03fs4dt8bo4zg00t49neeon1e");
    await mkdir(other, { recursive: true });
    await openSocket();

    await sockets.closeAll();

    expect(await readdir(join(socketDir, "egress"))).toEqual(["03fs4dt8bo4zg00t49neeon1e"]);
  });
});

describe("closeAll", () => {
  it("closes every socket and removes the directory when one file cannot be removed", async () => {
    const stuck = await openSocket();
    const other = (
      await sockets.open("019d0000-0000-7000-8000-0000000000b9", targetPath)
    )._unsafeUnwrap();
    await rm(stuck.path);
    await mkdir(stuck.path);

    await sockets.closeAll();

    expect([stuck.isListening(), other.isListening()]).toEqual([false, false]);
    expect(await readdir(join(socketDir, "egress"))).toEqual([]);
  });
});

describe("an acceptor that ends by itself", () => {
  it.each([
    { how: "closes", end: (server: net.Server) => server.close() },
    { how: "fails", end: (server: net.Server) => server.emit("error", new Error("accept")) },
  ])("is lost once when it $how", async ({ end }) => {
    const { socket, server } = await openWithServer();
    const lost = vi.fn();
    socket.onLost(lost);

    end(server);

    expect(socket.isListening()).toBe(false);
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
    await socket.close();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("cuts its connections and takes no more", async () => {
    await startTarget((socket) => socket.write("hi"));
    const { socket, server } = await openWithServer();
    const client = connect(socket.path);
    await once(client, "data");

    server.emit("error", new Error("accept"));

    await vi.waitFor(() => expect(client.destroyed).toBe(true));
    expect(server.listening).toBe(false);
  });
});

describe("another instance's directory", () => {
  it.each([
    INSTANCE,
    "00000000-0000-0000-0000-000000000000",
    "ffffffff-ffff-ffff-ffff-ffffffffffff",
  ])("names its instance: %s", async (instanceId) => {
    const dir = egressInstanceDir(socketDir, instanceId);
    await mkdir(dir, { recursive: true });

    expect(await listEgressSocketInstances(socketDir)).toEqual([instanceId]);
    expect(dir).toHaveLength(join(socketDir, "egress").length + 26);
  });

  it("is listed by its instance, and removed", async () => {
    expect(await listEgressSocketInstances(socketDir)).toEqual([]);
    await openSocket();
    for (const other of [
      "not-an-instance",
      INSTANCE,
      "z".repeat(25),
      SHORT_INSTANCE.toUpperCase(),
    ]) {
      await mkdir(join(socketDir, "egress", other));
    }
    expect(await listEgressSocketInstances(socketDir)).toEqual([INSTANCE]);

    await removeEgressSocketInstance(socketDir, INSTANCE);
    await removeEgressSocketInstance(socketDir, INSTANCE);

    expect(await listEgressSocketInstances(socketDir)).toEqual([]);
  });
});
