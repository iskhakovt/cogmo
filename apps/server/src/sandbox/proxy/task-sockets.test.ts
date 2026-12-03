import { mkdtemp, readdir, rm } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { type TaskSocket, TaskSockets } from "./task-sockets.js";
import type { TaskScope } from "./types.js";

const SCOPE: TaskScope = {
  taskId: "019d0000-0000-7000-8000-00000000aaaa",
  anchor: null,
  parentDepth: 0,
  runtime: "runc",
  cgroupParent: "cogmo-task-abc.slice",
  instanceId: "019d0000-0000-7000-8000-0000000000ff",
  resourceLimits: { cpus: 1, memory_bytes: 1024 ** 3, pids: 64 },
  ttlExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
};

let dir: string;
let sockets: TaskSockets;
/** The task socket each accepted connection was handed with, in order. */
let accepted: TaskSocket[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cogmo-task-sockets-"));
  accepted = [];
  sockets = new TaskSockets({
    socketDir: dir,
    onConnection: (socket, task) => {
      accepted.push(task);
      socket.destroy();
    },
  });
});

afterEach(async () => {
  await sockets.closeAll();
  await rm(dir, { recursive: true, force: true });
});

/** Connect to `path` and resolve once the socket has handed the connection on. */
async function connect(path: string): Promise<TaskSocket> {
  const before = accepted.length;
  const client = net.createConnection({ path });
  client.on("error", () => {});
  await new Promise<void>((resolve) => client.once("close", () => resolve()));
  return expectDefined(accepted[before], "the accepted connection's task socket");
}

describe("TaskSockets", () => {
  it("names a task's volume creates in flight on its serving and retiring sockets, and no other task's", async () => {
    const other: TaskScope = { ...SCOPE, taskId: "019d0000-0000-7000-8000-00000000bbbb" };
    const settle = Promise.withResolvers<void>();
    const admitNamed = (task: TaskSocket, name: string) =>
      void expectOk(task.volumeCreates.admit(name)).run(() => settle.promise);
    const retiringTask = await connect(await sockets.register(SCOPE));
    admitNamed(retiringTask, "vol-retiring");
    const tearingDown = sockets.unregister(SCOPE.taskId);
    admitNamed(await connect(await sockets.register(SCOPE)), "vol-serving");
    admitNamed(await connect(await sockets.register(other)), "vol-other");

    expect(sockets.admittedNames(SCOPE.taskId, "volume")).toEqual(
      new Set(["vol-retiring", "vol-serving"]),
    );
    expect(sockets.admittedNames(other.taskId, "volume")).toEqual(new Set(["vol-other"]));
    expect(sockets.admittedNames(SCOPE.taskId, "container")).toEqual(new Set());

    settle.resolve();
    await tearingDown;
    expect(sockets.admittedNames(SCOPE.taskId, "volume")).toEqual(new Set());
  });

  it("binds each registration on a path of its own, which an upsert keeps", async () => {
    const first = await sockets.register(SCOPE);
    const upserted = await sockets.register({ ...SCOPE, anchor: { rowId: "r", dockerId: "d" } });
    await sockets.unregister(SCOPE.taskId);
    const again = await sockets.register(SCOPE);

    expect(basename(first)).toBe(`${SCOPE.taskId}-1.sock`);
    expect(upserted).toBe(first);
    expect(basename(again)).toBe(`${SCOPE.taskId}-2.sock`);
  });

  it("hands each connection the socket serving the latest scope, and retiring once torn down", async () => {
    const path = await sockets.register(SCOPE);
    await sockets.register({ ...SCOPE, anchor: { rowId: "r", dockerId: "d" } });
    const task = await connect(path);

    expect(task.state).toEqual({
      kind: "serving",
      scope: { ...SCOPE, anchor: { rowId: "r", dockerId: "d" } },
    });
    await sockets.unregister(SCOPE.taskId);
    expect(task.state).toEqual({ kind: "retiring" });
    expect(task.signal.aborted).toBe(true);
  });

  it("keeps a serving registration's anchor on an upsert that names none", async () => {
    const anchor = { rowId: "r", dockerId: "d" };
    const path = await sockets.register({ ...SCOPE, anchor });
    const task = await connect(path);

    await sockets.register(SCOPE);

    expect(task.state).toEqual({ kind: "serving", scope: { ...SCOPE, anchor } });
  });

  it("sets the anchor of a serving registration", async () => {
    const path = await sockets.register(SCOPE);
    const task = await connect(path);

    const anchored = sockets.anchor(SCOPE.taskId, path, { rowId: "r", dockerId: "d" });

    expect(anchored.isOk()).toBe(true);
    expect(task.state).toEqual({
      kind: "serving",
      scope: { ...SCOPE, anchor: { rowId: "r", dockerId: "d" } },
    });
  });

  it.each([
    ["never registered", async () => undefined],
    ["unregistered", async () => sockets.unregister(SCOPE.taskId)],
    ["being torn down", async () => void sockets.unregister(SCOPE.taskId)],
  ])("refuses an anchor for a task %s, as not_serving", async (label, settle) => {
    const path =
      label === "never registered"
        ? join(dir, `${SCOPE.taskId}-1.sock`)
        : await sockets.register(SCOPE);
    await settle();

    const anchored = sockets.anchor(SCOPE.taskId, path, { rowId: "r", dockerId: "d" });

    expect(anchored._unsafeUnwrapErr()).toEqual({ kind: "not_serving" });
  });

  it("refuses an anchor for a registration torn down since, leaving the newer one unanchored", async () => {
    const old = await sockets.register(SCOPE);
    await sockets.unregister(SCOPE.taskId);
    const current = await sockets.register(SCOPE);
    const task = await connect(current);

    const anchored = sockets.anchor(SCOPE.taskId, old, { rowId: "r", dockerId: "d" });

    expect(anchored._unsafeUnwrapErr()).toEqual({ kind: "not_serving" });
    expect(task.state).toEqual({ kind: "serving", scope: SCOPE });
  });

  it("releases the registration a path names, and leaves a newer registration of the task serving", async () => {
    const old = await sockets.register(SCOPE);
    await sockets.unregister(SCOPE.taskId);
    const current = await sockets.register(SCOPE);
    const task = await connect(current);

    await sockets.release(SCOPE.taskId, old);
    expect(task.state).toEqual({ kind: "serving", scope: SCOPE });

    await sockets.release(SCOPE.taskId, current);
    expect(task.state).toEqual({ kind: "retiring" });
  });

  it("keeps a new registration's socket file when the old one's listener closes after it bound", async () => {
    const old = await sockets.register(SCOPE);
    const tearingDown = sockets.unregister(SCOPE.taskId);
    const again = await sockets.register(SCOPE);
    await tearingDown;

    expect(again).not.toBe(old);
    const task = await connect(again);
    expect(task.socketPath).toBe(again);
  });

  it("lets an unregister during closeAll join its teardown", async () => {
    await sockets.register(SCOPE);
    const closing = sockets.closeAll();
    let joined = false;
    void sockets.unregister(SCOPE.taskId).then(() => {
      joined = true;
    });

    await Promise.resolve();
    expect(joined).toBe(false);
    await closing;
    expect(joined).toBe(true);
  });

  it("resolves a second closeAll only once the first's teardowns have finished", async () => {
    const path = await sockets.register(SCOPE);
    let unregistered = false;
    const first = sockets.closeAll();
    void sockets.unregister(SCOPE.taskId).then(() => {
      unregistered = true;
    });
    let secondDone = false;
    const second = sockets.closeAll().then(() => {
      secondDone = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(secondDone).toBe(false);
    await second;
    expect(unregistered).toBe(true);
    expect((await readdir(dir)).filter((f) => f.endsWith(".sock"))).toEqual([]);
    expect(basename(path)).toBe(`${SCOPE.taskId}-1.sock`);
    await first;
  });

  it("refuses a registration once closed", async () => {
    await sockets.closeAll();

    await expect(sockets.register(SCOPE)).rejects.toThrow("proxy is closed");
  });
});
