import { createHash } from "node:crypto";
import * as net from "node:net";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import {
  COMPOSE_UP_VOLUME_REQUESTS,
  COMPOSE_VOLUME_LABELS,
  DOCKER_CLI_ANONYMOUS_VOLUME_CREATE_REQUEST,
  DOCKER_CLI_VOLUME_CREATE_REQUEST,
} from "../../test/docker-volume-requests.js";
import { type FakeDaemonResponder, requestOverSocket } from "../../test/fake-docker-daemon.js";
import {
  DAEMON_VOLUMES,
  message,
  OWN,
  OWN_ROW,
  OWN_VOLUME,
  OWN_VOLUME_ROW,
  SCOPE,
  SIBLING_VOLUME,
  SKILLS_DEPS_VOLUME,
  TASK_ID,
  useProxyHarness,
  volumesApi,
} from "../../test/proxy-harness.js";
import type { TaskVolumeRow, VolumeRecordFailed } from "./types.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const h = useProxyHarness();

/** The labels the policy injects on a volume of the task. */
const COGMO_LABELS = {
  "cogmo.managed": "true",
  "cogmo.instance": SCOPE.instanceId,
  "cogmo.root_task": TASK_ID,
  "cogmo.parent": OWN.id,
  "cogmo.depth": "1",
};

/** The name the fake daemon gives its `n`th unnamed volume create. */
function unnamedVolume(n: number): string {
  return createHash("sha256").update(`volume-${n}`).digest("hex");
}

/** `count` rows of the task, `own-vol`'s first. */
function rows(count: number): ReadonlyArray<TaskVolumeRow> {
  return Array.from({ length: count }, (_, i) =>
    i === 0
      ? OWN_VOLUME_ROW
      : { ...OWN_VOLUME_ROW, id: `${OWN_VOLUME_ROW.id.slice(0, -4)}${i}0f0`, dockerId: `vol-${i}` },
  );
}

function create(body: unknown): ReturnType<typeof h.send> {
  return h.send("POST", "/volumes/create", JSON.stringify(body));
}

function posted(): string[] {
  return h.received().filter((line) => line.startsWith("POST"));
}

function forwardedBody(): unknown {
  const forwarded = expectDefined(
    h.daemon.requests().findLast((r) => r.method === "POST"),
    "volume create",
  );
  expect(forwarded.url).toMatch(/^(\/v[\d.]+)?\/volumes\/create/);
  expect(forwarded.headers["content-type"]).toBe("application/json");
  return JSON.parse(forwarded.body);
}

/** The daemon, holding each `POST` until the returned answer resolves. */
function holdingCreates(): { answer: PromiseWithResolvers<void>; api: FakeDaemonResponder } {
  const answer = Promise.withResolvers<void>();
  const api = volumesApi(DAEMON_VOLUMES);
  h.daemon.setResponder((req, res, raw) => {
    if (req.method !== "POST") return api(req, res, raw);
    void answer.promise.then(() => api(req, res, raw));
  });
  return { answer, api };
}

describe("volume create", () => {
  it("forwards the recorded Docker CLI 29.9.3 create with the Cogmo labels and records its row", async () => {
    const req = DOCKER_CLI_VOLUME_CREATE_REQUEST;

    const r = await h.send(req.method, req.path, req.body, { ...req.headers });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({ Driver: "local", Name: "capvol-cli", Labels: COGMO_LABELS });
    expect(h.volumes.record).toHaveBeenCalledWith(
      {
        dockerId: "capvol-cli",
        parentId: OWN_ROW.id,
        rootTaskId: TASK_ID,
        depth: 1,
        labels: COGMO_LABELS,
        ttlExpiresAt: SCOPE.ttlExpiresAt,
        instanceId: SCOPE.instanceId,
      },
      COGMO_LABELS,
    );
  });

  it("forwards the recorded anonymous create, taking no name lock, and records the daemon's name", async () => {
    const withNames = vi.spyOn(h.volumeLock, "withNames");
    const req = DOCKER_CLI_ANONYMOUS_VOLUME_CREATE_REQUEST;

    const r = await h.send(req.method, req.path, req.body, { ...req.headers });

    expect(r.status, r.body).toBe(201);
    expect(withNames).not.toHaveBeenCalled();
    expect(h.volumes.record).toHaveBeenCalledWith(
      expect.objectContaining({ dockerId: unnamedVolume(1) }),
      COGMO_LABELS,
    );
  });

  it("passes compose up's list, pre-create inspect and create, keeping compose's labels", async () => {
    const statuses = [];
    for (const req of COMPOSE_UP_VOLUME_REQUESTS) {
      const body = "body" in req ? req.body : undefined;
      statuses.push((await h.send(req.method, req.path, body, { ...req.headers })).status);
    }

    expect(statuses).toEqual([200, 404, 201]);
    expect(forwardedBody()).toEqual({
      Name: "capproj_data",
      Labels: { ...COMPOSE_VOLUME_LABELS, ...COGMO_LABELS },
    });
    expect(h.volumes.record).toHaveBeenCalledWith(
      expect.objectContaining({ dockerId: "capproj_data" }),
      { ...COMPOSE_VOLUME_LABELS, ...COGMO_LABELS },
    );
  });

  it("replaces a caller's cogmo labels, in any case", async () => {
    const r = await create({
      Name: "v",
      Labels: { "cogmo.root_task": "other", "Cogmo.Managed": "false", keep: "1" },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({ Name: "v", Labels: { keep: "1", ...COGMO_LABELS } });
  });

  it("drops zero DriverOpts", async () => {
    const r = await create({ Name: "v", DriverOpts: {} });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({ Name: "v", Labels: COGMO_LABELS });
  });

  it.each([
    ["a driver other than local", { Name: "v", Driver: "nfs" }],
    ["driver options", { Name: "v", DriverOpts: { type: "tmpfs" } }],
    ["a cluster volume spec", { Name: "v", ClusterVolumeSpec: { Group: "g" } }],
    ["a cogmo- name", { Name: "cogmo-task-home-x" }],
    ["a cogmo- name in another case", { Name: "Cogmo-Task-Home-X" }],
    ["the skills deps cache's name", { Name: SKILLS_DEPS_VOLUME }],
  ])("denies a create with %s, forwarding nothing", async (_label, body) => {
    const r = await create(body);

    h.expectRejected(r, 403, []);
  });

  it("answers 400 to a body whose Name is not a string", async () => {
    h.expectRejected(await create({ Name: 1 }), 400, []);
  });

  it("answers unavailable before the task's anchor exists, forwarding nothing", async () => {
    const socket = await h.proxy.registerTask({
      ...SCOPE,
      taskId: "019d0000-0000-7000-8000-00000000abcd",
      anchor: null,
    });

    const r = await requestOverSocket(socket, {
      method: "POST",
      path: "/volumes/create",
      body: JSON.stringify({ Name: "v" }),
    });

    expect(r.status, r.body).toBe(503);
    expect(posted()).toEqual([]);
  });

  it("answers unavailable once the task's row is reaped, its anchor still set, forwarding nothing", async () => {
    h.rows.forTask.mockReturnValue(okAsync([]));

    h.expectRejected(await create({ Name: "v" }), 503, []);
    expect(h.volumes.record).not.toHaveBeenCalled();
  });

  it.each<[VolumeRecordFailed["kind"], number]>([
    ["foreign", 403],
    ["other_instance", 503],
    ["record_failed", 500],
  ])("answers a %s record with %i, removing nothing", async (kind, status) => {
    h.volumes.record.mockReturnValue(errAsync({ kind }));

    const r = await create({ Name: "v" });

    expect(r.status, r.body).toBe(status);
    expect(h.received()).toEqual(["POST /volumes/create"]);
  });

  it("answers 502 to a 201 naming another volume than the one asked for, recording nothing", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "POST") return volumesApi(DAEMON_VOLUMES)(req, res, raw);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ Name: "elsewhere-vol", Labels: COGMO_LABELS }));
    });

    const r = await create({ Name: "v" });

    expect(r.status, r.body).toBe(502);
    expect(message(r)).toContain("names another volume than v");
    expect(r.body).not.toContain("elsewhere-vol");
    expect(h.volumes.record).not.toHaveBeenCalled();
  });

  it("answers 502 to a 201 that is not a volume, recording nothing", async () => {
    h.daemon.setResponder((_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end("not json");
    });

    const r = await create({ Name: "v" });

    expect(r.status, r.body).toBe(502);
    expect(h.volumes.record).not.toHaveBeenCalled();
  });

  it("relays a refusal from the daemon and records nothing", async () => {
    h.daemon.setResponder((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "no space left on device" }));
    });

    const r = await create({ Name: "v" });

    expect(r.status, r.body).toBe(500);
    expect(h.volumes.record).not.toHaveBeenCalled();
  });

  it("forwards a create of another task's volume name, whose 201 the record denies", async () => {
    h.volumes.record.mockReturnValue(errAsync({ kind: "foreign" }));

    const r = await create({ Name: SIBLING_VOLUME.name });

    expect(r.status, r.body).toBe(403);
    expect(h.volumes.record).toHaveBeenCalledWith(
      expect.objectContaining({ dockerId: SIBLING_VOLUME.name }),
      SIBLING_VOLUME.labels,
    );
  });
});

describe("volume cap", () => {
  it("forwards the 8th volume", async () => {
    h.volumes.forTask.mockReturnValue(okAsync(rows(7)));

    expect((await create({ Name: "v" })).status).toBe(201);
  });

  it.each([
    ["a named", { Name: "v" }],
    ["an unnamed", {}],
  ])("denies %s 9th volume, forwarding nothing", async (_label, body) => {
    h.volumes.forTask.mockReturnValue(okAsync(rows(8)));

    const r = await create(body);

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain("8");
  });

  it("forwards a create at the cap that names one of the task's rows", async () => {
    h.volumes.forTask.mockReturnValue(okAsync(rows(8)));

    const r = await create({ Name: OWN_VOLUME.name });

    expect(r.status, r.body).toBe(201);
    expect(h.volumes.record).toHaveBeenCalledWith(
      expect.objectContaining({ dockerId: OWN_VOLUME.name }),
      OWN_VOLUME.labels,
    );
  });

  it("counts a create admitted and not yet answered", async () => {
    h.volumes.forTask.mockReturnValue(okAsync(rows(7)));
    const { answer } = holdingCreates();
    const first = create({ Name: "first" });
    await vi.waitFor(() => expect(h.daemon.started()).toContain("POST /volumes/create"));

    const second = await create({});
    answer.resolve();

    expect(second.status, second.body).toBe(403);
    expect((await first).status).toBe(201);
  });

  it("counts an admitted create of one of the task's rows as zero", async () => {
    h.volumes.forTask.mockReturnValue(okAsync(rows(7)));
    const { answer } = holdingCreates();
    const exempt = create({ Name: OWN_VOLUME.name });
    await vi.waitFor(() => expect(h.daemon.started()).toContain("POST /volumes/create"));

    const second = create({ Name: "v" });
    await vi.waitFor(() => expect(h.daemon.started()).toHaveLength(2));
    answer.resolve();

    expect((await second).status).toBe(201);
    expect((await exempt).status).toBe(201);
  });

  it("counts a volume create against the volume cap, not the child or network caps", async () => {
    h.volumes.forTask.mockReturnValue(okAsync(rows(7)));
    const answer = Promise.withResolvers<void>();
    const api = volumesApi(DAEMON_VOLUMES);
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/containers/create") return api(req, res, raw);
      void answer.promise.then(() => api(req, res, raw));
    });
    const container = h.send("POST", "/containers/create", JSON.stringify({ Image: "alpine:3" }));
    await vi.waitFor(() => expect(h.daemon.started()).toContain("POST /containers/create"));

    const volume = await create({ Name: "v" });
    answer.resolve();

    expect(volume.status, volume.body).toBe(201);
    expect((await container).status).toBe(201);
  });

  it("answers unavailable when the volume rows cannot be read, forwarding nothing", async () => {
    h.volumes.forTask.mockReturnValue(errAsync({ kind: "store_failed", cause: new Error("db") }));

    h.expectRejected(await create({ Name: "v" }), 503, []);
    expect((await h.volumeLock.withName("v", { waitMs: 0 }, async () => "free")).isOk()).toBe(true);
  });
});

describe("volume create under the name lock", () => {
  it("waits for a DELETE of its name, then counts against the cap the row that DELETE reaped", async () => {
    let current = rows(8);
    h.volumes.forTask.mockImplementation(() => okAsync(current));
    h.volumes.reaped.mockImplementation((row) => {
      current = current.filter((r) => r.id !== row.id);
      return okAsync(undefined);
    });
    const removed = Promise.withResolvers<void>();
    const api = volumesApi(DAEMON_VOLUMES);
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "DELETE") return api(req, res, raw);
      void removed.promise.then(() => api(req, res, raw));
    });
    const remove = h.send("DELETE", `/volumes/${OWN_VOLUME.name}`);
    await vi.waitFor(() => expect(h.received()).toContain(`DELETE /volumes/${OWN_VOLUME.name}`));

    const recreate = h.send("POST", "/volumes/create", JSON.stringify({ Name: OWN_VOLUME.name }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(posted()).toEqual([]);
    removed.resolve();

    expect((await remove).status).toBe(204);
    expect((await recreate).status).toBe(201);
    expect(h.received().slice(-2)).toEqual([
      `DELETE /volumes/${OWN_VOLUME.name}`,
      "POST /volumes/create",
    ]);
    expect(h.volumes.reaped.mock.invocationCallOrder[0]).toBeLessThan(
      expectDefined(h.volumes.record.mock.invocationCallOrder[0], "record"),
    );
  });

  it("answers unavailable to a named create whose name stays held for 5 seconds, forwarding nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const released = Promise.withResolvers<void>();
      const held = h.volumeLock.withName("v", { waitMs: 0 }, () => released.promise);
      const withNames = vi.spyOn(h.volumeLock, "withNames");
      const sent = create({ Name: "v" });
      while (withNames.mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      await vi.advanceTimersByTimeAsync(5_000);
      const r = await sent;

      h.expectRejected(r, 503, []);
      expect(message(r)).toContain("busy");
      released.resolve();
      await held;
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds its name until its row is written", async () => {
    const written = Promise.withResolvers<void>();
    h.volumes.record.mockImplementation(() =>
      ResultAsync.fromSafePromise(written.promise.then(() => OWN_VOLUME_ROW)),
    );
    const sent = create({ Name: "v" });
    await vi.waitFor(() => expect(h.volumes.record).toHaveBeenCalled());

    expect((await h.volumeLock.withName("v", { waitMs: 20 }, async () => "free")).isErr()).toBe(
      true,
    );
    written.resolve();

    expect((await sent).status).toBe(201);
    expect((await h.volumeLock.withName("v", { waitMs: 0 }, async () => "free")).isOk()).toBe(true);
  });
});

describe("teardown and volume creates", () => {
  it("waits for an admitted volume create before it ends the socket", async () => {
    const { answer } = holdingCreates();
    const sent = create({ Name: "v" });
    await vi.waitFor(() => expect(h.daemon.started()).toContain("POST /volumes/create"));
    let tornDown = false;

    const teardown = h.proxy.unregisterTask(TASK_ID).then(() => {
      tornDown = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tornDown).toBe(false);
    answer.resolve();
    await teardown;

    expect((await sent).status).toBe(201);
    expect(h.volumes.record).toHaveBeenCalledTimes(1);
  });

  it("answers unavailable to a create its policy refuses once teardown has begun", async () => {
    const { answer } = holdingCreates();
    const first = create({ Name: "first" });
    await vi.waitFor(() => expect(h.daemon.started()).toContain("POST /volumes/create"));
    const body = JSON.stringify({ Name: "second", Driver: "nfs" });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    let reply = "";
    client.on("data", (chunk: Buffer) => {
      reply += chunk.toString("latin1");
    });
    client.write(
      `POST /volumes/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    const teardown = h.proxy.unregisterTask(TASK_ID);
    client.write(body);
    await vi.waitFor(() => expect(reply).toMatch(/^HTTP\/1\.1 \d{3}/));
    answer.resolve();
    await teardown;
    await first;
    client.destroy();

    expect(reply).toMatch(/^HTTP\/1\.1 503/);
    expect(h.daemon.started()).toEqual(["POST /volumes/create"]);
  });
});

describe("a volume row insert past the create's deadline", () => {
  /** Resolve once `ready` holds, polling on the check phase, which fake timers leave alone. */
  async function until(ready: () => boolean): Promise<void> {
    while (!ready()) await new Promise((resolve) => setImmediate(resolve));
  }

  /** A record held until `written` resolves, then answering as `late` does. */
  function holdRecord(late: () => ResultAsync<TaskVolumeRow, VolumeRecordFailed>) {
    const written = Promise.withResolvers<void>();
    h.volumes.record.mockReturnValueOnce(new ResultAsync(written.promise.then(() => late())));
    return written;
  }

  /** Send `body`, and answer it once its record has hung for 60 seconds. */
  async function cutOffCreate(body: unknown): Promise<Awaited<ReturnType<typeof create>>> {
    let answered = false;
    const sent = create(body).finally(() => {
      answered = true;
    });
    await until(() => h.volumes.record.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    return sent;
  }

  it.each([
    ["an unnamed", {}],
    ["a named", { Name: "v" }],
  ])(
    "answers %s create 502 at 60 seconds, counting it under the cap until its insert settles",
    async (_l, body) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        h.volumes.forTask.mockReturnValue(okAsync(rows(7)));
        const written = holdRecord(() => errAsync({ kind: "record_failed" }));

        const r = await cutOffCreate(body);

        expect(r.status, r.body).toBe(502);
        expect(message(r)).toContain("cut off while its row was being written");
        expect((await create({ Name: "next" })).status).toBe(403);
        written.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect((await create({ Name: "next" })).status).toBe(201);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("discards an unnamed create's volume under its name's lock once its cut-off insert settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const name = unnamedVolume(1);
      const written = holdRecord(() => okAsync({ ...OWN_VOLUME_ROW, dockerId: name }));
      let lockHeld: boolean | undefined;
      h.volumes.discard.mockImplementation(async (held) => {
        let probed = false;
        // A probe that waits runs once the discard releases the name.
        void h.volumeLock.withName(held.name, { waitMs: null }, async () => {
          probed = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        lockHeld = !probed;
      });

      expect((await cutOffCreate({})).status).toBe(502);
      expect(h.volumes.discard).not.toHaveBeenCalled();
      written.resolve();
      await until(() => lockHeld !== undefined);

      expect(h.volumes.discard).toHaveBeenCalledWith(
        { name },
        expect.objectContaining({ dockerId: name, rootTaskId: TASK_ID }),
      );
      expect(lockHeld).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts an unnamed create under the cap until its discard finishes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.volumes.forTask.mockReturnValue(okAsync(rows(7)));
      const discarded = Promise.withResolvers<void>();
      h.volumes.discard.mockReturnValue(discarded.promise);
      const written = holdRecord(() => errAsync({ kind: "record_failed" }));

      expect((await cutOffCreate({})).status).toBe(502);
      written.resolve();
      await until(() => h.volumes.discard.mock.calls.length === 1);
      expect((await create({ Name: "next" })).status).toBe(403);
      discarded.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect((await create({ Name: "next" })).status).toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a discard that throws after the 502 and ends the admission, leaving no rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (cause: unknown) => unhandled.push(cause);
    process.on("unhandledRejection", onUnhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.volumes.forTask.mockReturnValue(okAsync(rows(7)));
      const bug = new TypeError("a bug in the discard");
      h.volumes.discard.mockRejectedValue(bug);
      const written = holdRecord(() => errAsync({ kind: "record_failed" }));

      expect((await cutOffCreate({})).status).toBe(502);
      written.resolve();
      await until(() => log.error.mock.calls.length > 0);
      await vi.advanceTimersByTimeAsync(0);

      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: bug }),
        expect.stringContaining("discarding a volume threw"),
      );
      expect((await create({ Name: "next" })).status).toBe(201);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("hides a volume whose discard is pending from inspect, DELETE and list, though its row committed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const name = unnamedVolume(1);
    const written = holdRecord(() => errAsync({ kind: "record_failed" }));
    try {
      expect((await cutOffCreate({})).status).toBe(502);
    } finally {
      vi.useRealTimers();
    }
    h.volumes.forTask.mockReturnValue(okAsync([{ ...OWN_VOLUME_ROW, dockerId: name }]));

    const inspected = await h.send("GET", `/volumes/${name}`);
    const removed = await h.send("DELETE", `/volumes/${name}`);
    const listed = await h.send("GET", "/volumes");
    written.resolve();
    await vi.waitFor(() => expect(h.volumes.discard).toHaveBeenCalledTimes(1));

    expect(inspected.status, inspected.body).toBe(404);
    expect(removed.status, removed.body).toBe(404);
    expect(listed.status, listed.body).toBe(200);
    expect(listed.body).not.toContain(name);
    expect(h.received().filter((line) => line.includes(name))).toEqual([]);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("keeps a volume out of the list while its discard runs, and shows a kept one once it ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const name = unnamedVolume(1);
    const discarded = Promise.withResolvers<void>();
    try {
      h.volumes.discard.mockReturnValue(discarded.promise);
      const written = holdRecord(() => okAsync({ ...OWN_VOLUME_ROW, dockerId: name }));
      expect((await cutOffCreate({})).status).toBe(502);
      written.resolve();
      await until(() => h.volumes.discard.mock.calls.length === 1);
    } finally {
      vi.useRealTimers();
    }
    h.volumes.forTask.mockReturnValue(okAsync([{ ...OWN_VOLUME_ROW, dockerId: name }]));

    const during = await h.send("GET", "/volumes");
    discarded.resolve();
    // The discard kept it (its labels named another task, say): visible once the discard ends.
    await new Promise((resolve) => setImmediate(resolve));
    const after = await h.send("GET", "/volumes");

    expect(during.status, during.body).toBe(200);
    expect(during.body).not.toContain(name);
    expect(after.status, after.body).toBe(200);
    expect(after.body).toContain(name);
  });

  it("keeps the volume a named create returned before the pending discard took the name", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const name = unnamedVolume(1);
    const written = holdRecord(() => errAsync({ kind: "record_failed" }));
    try {
      expect((await cutOffCreate({})).status).toBe(502);
    } finally {
      vi.useRealTimers();
    }
    // The cut-off insert committed: a list shows the name, and a create of it is exempt.
    h.volumes.forTask.mockReturnValue(okAsync([{ ...OWN_VOLUME_ROW, dockerId: name }]));

    expect((await create({ Name: name })).status).toBe(201);
    // Returned, so the task owns it while the discard is still pending.
    expect((await h.send("GET", `/volumes/${name}`)).status).toBe(200);
    written.resolve();
    await vi.waitFor(() =>
      expect(log.info).toHaveBeenCalledWith(
        { dockerId: name },
        expect.stringContaining("returned by a named create"),
      ),
    );

    expect(h.volumes.discard).not.toHaveBeenCalled();
  });

  it("serialises an exempt re-create of the discarded name behind the discard", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const name = unnamedVolume(1);
    const discarded = Promise.withResolvers<void>();
    try {
      h.volumes.discard.mockReturnValue(discarded.promise);
      const written = holdRecord(() => okAsync({ ...OWN_VOLUME_ROW, dockerId: name }));
      expect((await cutOffCreate({})).status).toBe(502);
      written.resolve();
      await until(() => h.volumes.discard.mock.calls.length === 1);
    } finally {
      vi.useRealTimers();
    }
    h.volumes.forTask.mockReturnValue(okAsync([{ ...OWN_VOLUME_ROW, dockerId: name }]));
    h.volumes.forTask.mockClear();

    const recreate = create({ Name: name });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.volumes.forTask).not.toHaveBeenCalled();
    expect(posted()).toHaveLength(1);
    discarded.resolve();

    expect((await recreate).status).toBe(201);
    expect(posted()).toHaveLength(2);
  });

  it("keeps a named create's volume and its late row, holding its name until its insert settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const written = holdRecord(() => okAsync({ ...OWN_VOLUME_ROW, dockerId: "v" }));
    try {
      expect((await cutOffCreate({ Name: "v" })).status).toBe(502);
    } finally {
      vi.useRealTimers();
    }
    expect((await h.volumeLock.withName("v", { waitMs: 20 }, async () => "free")).isErr()).toBe(
      true,
    );
    written.resolve();
    await vi.waitFor(async () =>
      expect((await h.volumeLock.withName("v", { waitMs: 0 }, async () => "free")).isOk()).toBe(
        true,
      ),
    );

    expect(h.volumes.discard).not.toHaveBeenCalled();
    expect(h.volumes.reaped).not.toHaveBeenCalled();
    expect(h.received().filter((line) => line.startsWith("DELETE"))).toEqual([]);
  });
});
