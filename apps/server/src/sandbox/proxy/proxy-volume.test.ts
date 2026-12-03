import * as net from "node:net";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { expectDefined } from "../../test/assertions.js";
import {
  COMPOSE_DOWN_VOLUME_REQUESTS,
  COMPOSE_UP_VOLUME_REQUESTS,
  DOCKER_CLI_VOLUME_RM_REQUEST,
} from "../../test/docker-volume-requests.js";
import { type FakeDaemonResponder, respondJson } from "../../test/fake-docker-daemon.js";
import {
  COGMO_VOLUME,
  DAEMON_VOLUMES,
  GONE_VOLUME_ROW,
  message,
  OWN_VOLUME,
  OWN_VOLUME_ROW,
  REUSED_VOLUME,
  SCOPE,
  SIBLING_VOLUME,
  TASK_ID,
  useProxyHarness,
  volumesApi,
} from "../../test/proxy-harness.js";
import type { StoreFailed, TaskVolumeRow } from "./types.js";

const h = useProxyHarness();

const STORE_FAILED: StoreFailed = { kind: "store_failed", cause: new Error("db") };

/** The daemon's volumes as the test starts, in a state of their own. */
let volumes: FakeDaemonResponder;

beforeEach(() => {
  volumes = volumesApi(DAEMON_VOLUMES);
  h.daemon.setResponder(volumes);
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Resolve once `ready` holds, polling on the event loop's check phase:
 * `vi.waitFor` advances fake timers, which would fire the bounds under test.
 */
async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise((resolve) => setImmediate(resolve));
}

/** Whether the volume name lock grants `name` at once. */
async function isFree(name: string): Promise<boolean> {
  return (await h.volumeLock.withName(name, { waitMs: 0 }, async () => undefined)).isOk();
}

/** Hold `name` until the returned release is called. */
function holdName(name: string): { release: () => void; held: Promise<unknown> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  const held = h.volumeLock.withName(name, { waitMs: 0 }, () => promise);
  return { release: () => resolve(), held };
}

const VolumeListSchema = z.object({
  Volumes: z.array(z.looseObject({ Name: z.string() })),
  Warnings: z.array(z.string()),
});

/** A compose-labelled volume of the task's, with a row. */
const COMPOSE_VOLUME = {
  name: "capproj_data",
  labels: { ...OWN_VOLUME.labels, "com.docker.compose.project": "capproj" },
};
const COMPOSE_VOLUME_ROW: TaskVolumeRow = { ...OWN_VOLUME_ROW, dockerId: "capproj_data" };

describe("volume inspect", () => {
  it("answers an owned volume's inspect with the inspect that checked it", async () => {
    const r = await h.send("GET", "/v1.56/volumes/own-vol");

    expect(r.status, r.body).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ Name: "own-vol", Labels: OWN_VOLUME.labels });
    expect(h.received()).toEqual(["GET /v1.56/volumes/own-vol"]);
    expect(await isFree("own-vol")).toBe(true);
  });

  it.each([
    ["a sibling's volume", SIBLING_VOLUME.name],
    ["Cogmo's volume", COGMO_VOLUME.name],
    ["a missing volume", "no-such-vol"],
  ])("answers the daemon's 404 for %s with no row, contacting no daemon", async (_label, name) => {
    const r = await h.send("GET", `/volumes/${name}`);

    h.expectRejected(r, 404, []);
    expect(message(r)).toBe(`get ${name}: no such volume`);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("answers 404 for a row whose name now holds a volume with other labels, writing nothing", async () => {
    const r = await h.send("GET", `/volumes/${REUSED_VOLUME.name}`);

    h.expectRejected(r, 404, [`GET /volumes/${REUSED_VOLUME.name}`]);
    expect(message(r)).toBe(`get ${REUSED_VOLUME.name}: no such volume`);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("answers 404 for a volume whose instance label is not the row's", async () => {
    h.daemon.setResponder(
      volumesApi([{ ...OWN_VOLUME, labels: { ...OWN_VOLUME.labels, "cogmo.instance": "other" } }]),
    );

    const r = await h.send("GET", "/volumes/own-vol");

    expect(r.status, r.body).toBe(404);
  });

  it("moves a row whose volume the daemon no longer has to gone and answers its 404", async () => {
    const r = await h.send("GET", `/volumes/${GONE_VOLUME_ROW.dockerId}`);

    h.expectRejected(r, 404, [`GET /volumes/${GONE_VOLUME_ROW.dockerId}`]);
    expect(message(r)).toBe(`get ${GONE_VOLUME_ROW.dockerId}: no such volume`);
    expect(h.volumes.reaped).toHaveBeenCalledWith(GONE_VOLUME_ROW, "gone");
  });

  it("answers the 404 when the gone write fails", async () => {
    h.volumes.reaped.mockReturnValue(errAsync(STORE_FAILED));

    const r = await h.send("GET", `/volumes/${GONE_VOLUME_ROW.dockerId}`);

    expect(r.status, r.body).toBe(404);
    expect(await isFree(GONE_VOLUME_ROW.dockerId)).toBe(true);
  });

  it("answers unavailable when the volume rows cannot be read, contacting no daemon, and releases the name", async () => {
    h.volumes.forTask.mockReturnValue(errAsync(STORE_FAILED));

    const r = await h.send("GET", "/volumes/own-vol");

    h.expectRejected(r, 503, []);
    expect(await isFree("own-vol")).toBe(true);
  });

  it.each([
    ["a 500", (res: Parameters<FakeDaemonResponder>[1]) => respondJson(res, 500, { message: "x" })],
    [
      "a reply that is not a volume",
      (res: Parameters<FakeDaemonResponder>[1]) => respondJson(res, 200, [1, 2]),
    ],
  ])("answers unavailable to an inspect answered with %s, writing nothing", async (_l, answer) => {
    h.daemon.setResponder((_req, res) => answer(res));

    const r = await h.send("GET", "/volumes/own-vol");

    expect(r.status, r.body).toBe(503);
    expect(r.body).not.toContain("[1,2]");
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("answers unavailable to an inspect the daemon has not answered in 5 seconds, and releases the name", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.daemon.setResponder(() => {});

    let answered = false;
    const sent = h.send("GET", "/volumes/own-vol").finally(() => {
      answered = true;
    });
    await until(() => h.received().length === 1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const r = await sent;

    expect(r.status, r.body).toBe(503);
    expect(await isFree("own-vol")).toBe(true);
  });
});

const CREATE_OWN = JSON.stringify({ Name: "own-vol" });
const CREATE_V = JSON.stringify({ Name: "v" });

describe("volume name lock and the request's end", () => {
  it("answers 404 to an inspect the daemon answers for a volume of another name, writing nothing", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.method === "GET" && req.url === "/volumes/own-vol"
        ? respondJson(res, 200, { Name: "other-vol", Labels: OWN_VOLUME.labels })
        : volumes(req, res, raw),
    );

    const r = await h.send("GET", "/volumes/own-vol");

    expect(r.status, r.body).toBe(404);
    expect(r.body).not.toContain("other-vol");
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("releases the name of an inspect the task's teardown cuts off", async () => {
    h.daemon.setResponder(() => {});
    const sent = h.send("GET", "/volumes/own-vol").catch(() => null);
    await vi.waitFor(() => expect(h.daemon.started()).toEqual(["GET /volumes/own-vol"]));
    expect(await isFree("own-vol")).toBe(false);

    await h.proxy.unregisterTask(TASK_ID);
    await sent;

    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it.each([
    ["an inspect", "GET /volumes/own-vol HTTP/1.1\r\nHost: docker\r\n\r\n"],
    [
      "a named create",
      `POST /volumes/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${CREATE_OWN.length}\r\n\r\n${CREATE_OWN}`,
    ],
  ])("leaves the name's queue once %s's client hangs up, sending nothing", async (_l, request) => {
    const held = holdName("own-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(request);
    await vi.waitFor(() => expect(withNames).toHaveBeenCalledTimes(1));
    const waited = expectDefined(withNames.mock.results[0], "the request's wait").value;

    client.destroy();

    expect(await waited).toEqual(
      expect.objectContaining({ error: { kind: "aborted", name: "own-vol" } }),
    );
    held.release();
    await held.held;
    expect(h.received()).toEqual([]);
    expect(h.volumes.forTask).not.toHaveBeenCalled();
  });
});

describe("a volume request whose client hangs up under the name lock", () => {
  it("sends nothing for a request queued behind another's, once its client hangs up", async () => {
    const answer = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "DELETE") return volumes(req, res, raw);
      void answer.promise.then(() => volumes(req, res, raw));
    });
    const first = h.send("DELETE", "/volumes/own-vol");
    await vi.waitFor(() => expect(h.received()).toContain("DELETE /volumes/own-vol"));
    const queued = net.createConnection({ path: h.socket });
    queued.on("error", () => {});
    queued.write("DELETE /volumes/own-vol HTTP/1.1\r\nHost: docker\r\n\r\n");
    await new Promise((resolve) => setTimeout(resolve, 50));

    queued.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer.resolve();
    expect((await first).status).toBe(204);
    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));

    expect(h.received()).toEqual(["GET /volumes/own-vol", "DELETE /volumes/own-vol"]);
  });

  it.each([
    ["an inspect", "GET"],
    ["a DELETE", "DELETE"],
  ])(
    "sends no ownership inspect, and writes no gone, for %s whose client hangs up during its row read",
    async (_l, method) => {
      const rowsRead = Promise.withResolvers<void>();
      h.volumes.forTask.mockReturnValue(
        ResultAsync.fromSafePromise(rowsRead.promise.then(() => [GONE_VOLUME_ROW])),
      );
      const client = net.createConnection({ path: h.socket });
      client.on("error", () => {});
      client.write(`${method} /volumes/gone-vol HTTP/1.1\r\nHost: docker\r\n\r\n`);
      await vi.waitFor(() => expect(h.volumes.forTask).toHaveBeenCalled());

      client.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
      rowsRead.resolve();

      await vi.waitFor(async () => expect(await isFree("gone-vol")).toBe(true));
      expect(h.received()).toEqual([]);
      expect(h.volumes.reaped).not.toHaveBeenCalled();
    },
  );

  it("aborts the ownership inspect of a request whose client hangs up while it runs", async () => {
    const inspecting = Promise.withResolvers<void>();
    let aborted = false;
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "GET") return volumes(req, res, raw);
      inspecting.resolve();
      res.on("close", () => {
        aborted = !res.writableEnded;
      });
    });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write("GET /volumes/own-vol HTTP/1.1\r\nHost: docker\r\n\r\n");
    await inspecting.promise;

    client.destroy();

    await vi.waitFor(() => expect(aborted).toBe(true));
    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));
  });

  it("sends nothing for a named create whose client hangs up after it holds the name", async () => {
    const rowsRead = Promise.withResolvers<void>();
    h.volumes.forTask.mockReturnValue(
      ResultAsync.fromSafePromise(rowsRead.promise.then(() => [OWN_VOLUME_ROW])),
    );
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /volumes/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${CREATE_V.length}\r\n\r\n${CREATE_V}`,
    );
    await vi.waitFor(() => expect(h.volumes.forTask).toHaveBeenCalled());

    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    rowsRead.resolve();

    await vi.waitFor(async () => expect(await isFree("v")).toBe(true));
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });
});

describe("volume name lock", () => {
  it("answers unavailable to a request that waits 5 seconds for a held name, contacting no daemon", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = holdName("own-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const sent = h.send("DELETE", "/volumes/own-vol");
    await until(() => withNames.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.received()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const r = await sent;

    h.expectRejected(r, 503, []);
    expect(message(r)).toContain("own-vol is busy");
    held.release();
    await held.held;
  });

  it("serves a request once the name's holder releases it", async () => {
    const held = holdName("own-vol");
    const sent = h.send("GET", "/volumes/own-vol");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.received()).toEqual([]);

    held.release();

    expect((await sent).status).toBe(200);
  });

  it("holds a DELETE's name until its row is written, after a client that hung up once it was sent", async () => {
    const answer = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    h.volumes.reaped.mockImplementation(() => ResultAsync.fromSafePromise(write.promise));
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "DELETE") return volumes(req, res, raw);
      void answer.promise.then(() => volumes(req, res, raw));
    });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write("DELETE /volumes/own-vol HTTP/1.1\r\nHost: docker\r\n\r\n");
    await vi.waitFor(() => expect(h.received()).toContain("DELETE /volumes/own-vol"));

    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer.resolve();
    await vi.waitFor(() =>
      expect(h.volumes.reaped).toHaveBeenCalledWith(OWN_VOLUME_ROW, "removed_by_task"),
    );
    expect(await isFree("own-vol")).toBe(false);

    write.resolve();
    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));
  });

  it("releases the name, sending nothing, for a client that hangs up before the DELETE is sent", async () => {
    const inspect = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "GET") return volumes(req, res, raw);
      void inspect.promise.then(() => volumes(req, res, raw));
    });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write("DELETE /volumes/own-vol HTTP/1.1\r\nHost: docker\r\n\r\n");
    await vi.waitFor(() => expect(h.received()).toEqual(["GET /volumes/own-vol"]));

    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    inspect.resolve();

    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));
    expect(h.received()).toEqual(["GET /volumes/own-vol"]);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("releases the name of a DELETE the task's teardown cuts off", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "DELETE") volumes(req, res, raw);
    });
    const sent = h.send("DELETE", "/volumes/own-vol").catch(() => null);
    await vi.waitFor(() => expect(h.received()).toContain("DELETE /volumes/own-vol"));

    await h.proxy.unregisterTask(TASK_ID);
    await sent;

    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("releases the name of a DELETE the daemon has not answered in 30 seconds, answering 502", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "DELETE") volumes(req, res, raw);
    });
    let answered = false;
    const sent = h.send("DELETE", "/volumes/own-vol").finally(() => {
      answered = true;
    });
    await until(() => h.received().includes("DELETE /volumes/own-vol"));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect((await sent).status).toBe(502);
    expect(await isFree("own-vol")).toBe(true);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });

  it("lets an ownership inspect's 404 wait for a create of the name, which then holds the volume", async () => {
    h.volumes.forTask.mockReturnValue(okAsync([OWN_VOLUME_ROW, GONE_VOLUME_ROW]));
    const created = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "POST") return volumes(req, res, raw);
      void created.promise.then(() => volumes(req, res, raw));
    });
    const create = h.send(
      "POST",
      "/volumes/create",
      JSON.stringify({ Name: GONE_VOLUME_ROW.dockerId }),
    );
    await vi.waitFor(() => expect(h.received()).toEqual(["POST /volumes/create"]));
    const inspect = h.send("GET", `/volumes/${GONE_VOLUME_ROW.dockerId}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.received()).toEqual(["POST /volumes/create"]);

    created.resolve();

    expect((await create).status).toBe(201);
    expect((await inspect).status).toBe(200);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
  });
});

describe("volume remove", () => {
  it("forwards an owned volume's DELETE after its inspect and records removed_by_task", async () => {
    const r = await h.send("DELETE", "/volumes/own-vol");

    expect(r.status, r.body).toBe(204);
    expect(h.received()).toEqual(["GET /volumes/own-vol", "DELETE /volumes/own-vol"]);
    expect(h.volumes.reaped).toHaveBeenCalledWith(OWN_VOLUME_ROW, "removed_by_task");
    expect(await isFree("own-vol")).toBe(true);
  });

  it("replays the recorded Docker CLI 29.9.3 volume rm by name", async () => {
    h.volumes.forTask.mockReturnValue(okAsync([{ ...OWN_VOLUME_ROW, dockerId: "capvol-cli" }]));
    h.daemon.setResponder(volumesApi([{ ...OWN_VOLUME, name: "capvol-cli" }]));
    const req = DOCKER_CLI_VOLUME_RM_REQUEST;

    const r = await h.send(req.method, req.path, undefined, { ...req.headers });

    expect(r.status, r.body).toBe(204);
    expect(h.received()).toEqual([
      "GET /v1.56/volumes/capvol-cli",
      "DELETE /v1.56/volumes/capvol-cli",
    ]);
  });

  it("replays compose's down -v, keeping the DELETE's force=1", async () => {
    h.volumes.forTask.mockReturnValue(okAsync([COMPOSE_VOLUME_ROW]));
    h.daemon.setResponder(volumesApi([COMPOSE_VOLUME]));

    const statuses = [];
    for (const req of COMPOSE_DOWN_VOLUME_REQUESTS) {
      statuses.push((await h.send(req.method, req.path, undefined, { ...req.headers })).status);
    }

    expect(statuses).toEqual([200, 204]);
    expect(h.received().at(-1)).toBe("DELETE /v1.56/volumes/capproj_data?force=1");
    expect(h.volumes.reaped).toHaveBeenCalledWith(COMPOSE_VOLUME_ROW, "removed_by_task");
  });

  it("records gone when the daemon answers the DELETE 404", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.method === "DELETE"
        ? respondJson(res, 404, { message: "get own-vol: no such volume" })
        : volumes(req, res, raw),
    );

    const r = await h.send("DELETE", "/volumes/own-vol");

    expect(r.status, r.body).toBe(404);
    expect(h.volumes.reaped).toHaveBeenCalledWith(OWN_VOLUME_ROW, "gone");
  });

  it("relays the daemon's 409 for a volume in use and writes nothing", async () => {
    h.daemon.setResponder(volumesApi([{ ...OWN_VOLUME, inUse: true }]));

    const r = await h.send("DELETE", "/volumes/own-vol");

    expect(r.status, r.body).toBe(409);
    expect(message(r)).toContain("in use");
    expect(h.volumes.reaped).not.toHaveBeenCalled();
    expect(await isFree("own-vol")).toBe(true);
  });

  it("relays the daemon's answer when the removed_by_task write fails", async () => {
    h.volumes.reaped.mockReturnValue(errAsync(STORE_FAILED));

    const r = await h.send("DELETE", "/volumes/own-vol");

    expect(r.status, r.body).toBe(204);
    expect(await isFree("own-vol")).toBe(true);
  });

  it.each([SIBLING_VOLUME.name, COGMO_VOLUME.name, "no-such-vol"])(
    "answers 404 to a DELETE of %s, forwarding nothing",
    async (name) => {
      const r = await h.send("DELETE", `/volumes/${name}`);

      h.expectRejected(r, 404, []);
      expect(message(r)).toBe(`get ${name}: no such volume`);
    },
  );

  it("answers 404 to a DELETE of a row whose name holds another task's volume, forwarding nothing", async () => {
    const r = await h.send("DELETE", `/volumes/${REUSED_VOLUME.name}`);

    h.expectRejected(r, 404, [`GET /volumes/${REUSED_VOLUME.name}`]);
  });

  it("moves a row whose volume is gone to gone without a DELETE", async () => {
    const r = await h.send("DELETE", `/volumes/${GONE_VOLUME_ROW.dockerId}`);

    h.expectRejected(r, 404, [`GET /volumes/${GONE_VOLUME_ROW.dockerId}`]);
    expect(h.volumes.reaped).toHaveBeenCalledWith(GONE_VOLUME_ROW, "gone");
  });
});

describe("volume list", () => {
  it("keeps only the volumes the task owns by row and labels", async () => {
    const r = await h.send("GET", "/volumes");

    expect(r.status, r.body).toBe(200);
    const listed = VolumeListSchema.parse(JSON.parse(r.body));
    expect(listed.Volumes.map((v) => v.Name)).toEqual(["own-vol"]);
    expect(h.received()).toEqual(["GET /volumes"]);
  });

  it("replays compose's label-filtered list, keeping the owned volume", async () => {
    h.volumes.forTask.mockReturnValue(okAsync([OWN_VOLUME_ROW, COMPOSE_VOLUME_ROW]));
    h.daemon.setResponder(volumesApi([...DAEMON_VOLUMES, COMPOSE_VOLUME]));
    const req = COMPOSE_UP_VOLUME_REQUESTS[0];

    const r = await h.send(req.method, req.path, undefined, { ...req.headers });

    expect(r.status, r.body).toBe(200);
    expect(VolumeListSchema.parse(JSON.parse(r.body)).Volumes.map((v) => v.Name)).toEqual([
      "capproj_data",
    ]);
  });

  it("answers unavailable to a list that is not a volume list", async () => {
    h.daemon.setResponder((_req, res) => respondJson(res, 200, [{ Name: "own-vol" }]));

    const r = await h.send("GET", "/volumes");

    expect(r.status, r.body).toBe(503);
  });

  it("answers unavailable when the volume rows cannot be read, contacting no daemon", async () => {
    h.volumes.forTask.mockReturnValue(errAsync(STORE_FAILED));

    h.expectRejected(await h.send("GET", "/volumes"), 503, []);
  });

  it("reads only the scope's instance", async () => {
    await h.send("GET", "/volumes");

    expect(h.volumes.forTask).toHaveBeenCalledWith(TASK_ID, SCOPE.instanceId);
  });
});
