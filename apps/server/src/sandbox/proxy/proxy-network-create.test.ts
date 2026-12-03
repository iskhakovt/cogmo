import { createHash } from "node:crypto";
import * as net from "node:net";
import { errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import {
  COMPOSE_NETWORK_LABELS,
  COMPOSE_UP_NETWORK_REQUESTS,
  DOCKER_CLI_NETWORK_CREATE_REQUEST,
} from "../../test/docker-network-requests.js";
import { requestOverSocket } from "../../test/fake-docker-daemon.js";
import {
  API,
  containerId,
  message,
  OWN,
  OWN_ROW,
  SCOPE,
  TASK_ID,
  useProxyHarness,
} from "../../test/proxy-harness.js";
import type { StoreFailed, TaskNetworkRow } from "./types.js";

const h = useProxyHarness();

/** The labels the policy injects on a network of the task. */
const COGMO_LABELS = {
  "cogmo.managed": "true",
  "cogmo.instance": SCOPE.instanceId,
  "cogmo.root_task": TASK_ID,
  "cogmo.parent": OWN.id,
  "cogmo.depth": "1",
};

/** The id the fake daemon gives its `n`th network create. */
function createdNetworkId(n: number): string {
  return createHash("sha256").update(`network-${n}`).digest("hex");
}

function rows(count: number): ReadonlyArray<TaskNetworkRow> {
  return Array.from({ length: count }, (_, i) => ({
    id: `019d0000-0000-7000-8000-0000000f${String(i).padStart(4, "0")}`,
    dockerId: containerId(`f${i}`),
  }));
}

function create(body: unknown): ReturnType<typeof h.send> {
  return h.send("POST", "/networks/create", JSON.stringify(body));
}

function posted(): string[] {
  return h.received().filter((line) => line.startsWith("POST"));
}

function forwardedBody(): unknown {
  const forwarded = expectDefined(h.daemon.requests().at(-1), "network create");
  expect(`${forwarded.method} ${forwarded.url}`).toMatch(/^POST (\/v[\d.]+)?\/networks\/create/);
  expect(forwarded.headers["content-type"]).toBe("application/json");
  return JSON.parse(forwarded.body);
}

describe("network create", () => {
  it("forwards the recorded Docker CLI 29.9.3 create with its zero fields dropped and the Cogmo labels", async () => {
    const req = DOCKER_CLI_NETWORK_CREATE_REQUEST;

    const r = await h.send(req.method, req.path, req.body, { ...req.headers });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({
      Name: "capnet-cli",
      Driver: "bridge",
      IPAM: { Driver: "default", Options: {}, Config: [] },
      Internal: false,
      Labels: COGMO_LABELS,
    });
    expect(h.networks.record).toHaveBeenCalledWith(
      {
        dockerId: createdNetworkId(1),
        parentId: OWN_ROW.id,
        rootTaskId: TASK_ID,
        depth: 1,
        labels: COGMO_LABELS,
        ttlExpiresAt: SCOPE.ttlExpiresAt,
        instanceId: SCOPE.instanceId,
      },
      expect.any(AbortSignal),
    );
  });

  it("forwards the recorded compose 5.6.1 create with its labels and the Cogmo labels", async () => {
    const req = expectDefined(COMPOSE_UP_NETWORK_REQUESTS[2], "compose create");

    const r = await h.send(req.method, req.path, req.body, { ...req.headers });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({
      Name: "capproj_backend",
      Driver: "",
      IPAM: null,
      Internal: false,
      Labels: { ...COMPOSE_NETWORK_LABELS, ...COGMO_LABELS },
    });
  });

  it("forwards testcontainers-node 12's network create, its other zero flags dropped", async () => {
    const labels = { "org.testcontainers": "true", "org.testcontainers.session-id": "abc" };

    const r = await create({
      Name: "3f0b8a4e-0d8c-4a3c-9a49-5d1f0e7c2b11",
      CheckDuplicate: true,
      Driver: "bridge",
      Internal: false,
      Attachable: false,
      Ingress: false,
      EnableIPv6: false,
      Labels: labels,
    });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({
      Name: "3f0b8a4e-0d8c-4a3c-9a49-5d1f0e7c2b11",
      Driver: "bridge",
      Internal: false,
      EnableIPv6: false,
      Labels: { ...labels, ...COGMO_LABELS },
    });
  });

  it.each(["EnableIPv4", "EnableIPv6"])(
    "forwards an explicit %s false, which disables the family, and leaves it out when absent",
    async (field) => {
      const r = await create({ Name: "n", [field]: false });

      expect(r.status, r.body).toBe(201);
      expect(forwardedBody()).toEqual({ Name: "n", [field]: false, Labels: COGMO_LABELS });

      expect((await create({ Name: "m" })).status).toBe(201);
      expect(forwardedBody()).toEqual({ Name: "m", Labels: COGMO_LABELS });
    },
  );

  it("replaces a caller's cogmo labels, in any case, and drops CheckDuplicate", async () => {
    const r = await create({
      Name: "n",
      CheckDuplicate: true,
      Labels: { "cogmo.root_task": "someone-else", "COGMO.Instance": "x", keep: "" },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwardedBody()).toEqual({ Name: "n", Labels: { keep: "", ...COGMO_LABELS } });
  });

  it.each([
    ["Driver", { Driver: "macvlan" }],
    ["Options", { Options: { "com.docker.network.bridge.name": "eth0" } }],
    ["a non-default IPAM driver", { IPAM: { Driver: "custom" } }],
    ["an IPAM subnet", { IPAM: { Driver: "default", Config: [{ Subnet: "10.9.0.0/16" }] } }],
    ["IPAM options", { IPAM: { Options: { foo: "bar" } } }],
    ["EnableIPv6", { EnableIPv6: true }],
    ["EnableIPv4", { EnableIPv4: true }],
    ["Attachable", { Attachable: true }],
    ["Ingress", { Ingress: true }],
    ["ConfigOnly", { ConfigOnly: true }],
    ["ConfigFrom", { ConfigFrom: { Network: "other" } }],
    ["Scope", { Scope: "swarm" }],
  ])("denies %s, forwarding nothing", async (_label, fields) => {
    const r = await create({ Name: "n", ...fields });

    h.expectRejected(r, 403, []);
  });

  it.each([
    ["a full lower-case id", "a".repeat(64)],
    ["another network's id", OWN.id],
    ["an id prefix", "a".repeat(63)],
    ["a short id prefix", OWN.id.slice(0, 12)],
    ["one hex digit", "c"],
  ])("denies a Name that is %s", async (_label, name) => {
    const r = await create({ Name: name });

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain("Name");
  });

  it.each([
    ["upper-case hex", "ABC123"],
    ["hex past 64 characters", "a".repeat(65)],
    ["hex with a non-hex character", "cafe-net"],
  ])("forwards a Name of %s", async (_label, name) => {
    const r = await create({ Name: name });

    expect(r.status, r.body).toBe(201);
  });

  it.each([
    ["no Name", {}],
    ["a Name that is not a string", { Name: 1 }],
  ])("answers 400 to a body with %s", async (_label, body) => {
    const r = await create(body);

    h.expectRejected(r, 400, []);
  });

  it("answers unavailable before the task's anchor exists, forwarding nothing", async () => {
    const socket = await h.proxy.registerTask({
      ...SCOPE,
      taskId: "019d0000-0000-7000-8000-00000000abcd",
      anchor: null,
    });

    const r = await requestOverSocket(socket, {
      method: "POST",
      path: "/networks/create",
      body: JSON.stringify({ Name: "n" }),
    });

    expect(r.status, r.body).toBe(503);
    expect(posted()).toEqual([]);
  });

  it("answers unavailable once the task's row is reaped, its anchor still set, forwarding nothing", async () => {
    h.rows.forTask.mockReturnValue(okAsync([]));

    const r = await create({ Name: "n" });

    h.expectRejected(r, 503, []);
    expect(h.networks.record).not.toHaveBeenCalled();
  });

  it("answers record_failed when the network's row cannot be written", async () => {
    h.networks.record.mockReturnValue(errAsync({ kind: "record_failed" }));

    const r = await create({ Name: "n" });

    expect(r.status, r.body).toBe(500);
    expect(posted()).toEqual(["POST /networks/create"]);
  });

  it("relays a refusal from the daemon and records nothing", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/networks/create") return API(req, res, raw);
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "network with name n already exists" }));
    });

    const r = await create({ Name: "n" });

    expect(r.status, r.body).toBe(409);
    expect(h.networks.record).not.toHaveBeenCalled();
  });
});

describe("network create the daemon does not answer", () => {
  it("answers 502 at its 60-second deadline, ending its admission and leaving no timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.daemon.setResponder((req, res, raw) => {
        if (!req.url.endsWith("/networks/create")) API(req, res, raw);
      });
      let answered = false;
      const sent = create({ Name: "slow" }).finally(() => {
        answered = true;
      });
      await vi.waitFor(() => expect(posted()).toEqual(["POST /networks/create"]), {
        interval: 0,
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect((await sent).status).toBe(502);
      expect(h.networks.record).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    const started = Date.now();
    await h.proxy.unregisterTask(TASK_ID);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("network cap", () => {
  it("forwards the 8th network", async () => {
    h.networks.forTask.mockReturnValue(okAsync(rows(7)));

    const r = await create({ Name: "n" });

    expect(r.status, r.body).toBe(201);
  });

  it("denies the 9th network, forwarding nothing", async () => {
    h.networks.forTask.mockReturnValue(okAsync(rows(8)));

    const r = await create({ Name: "n" });

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain("8");
  });

  it("forwards a create at the cap once the reconcile finds a counted network gone", async () => {
    const counted = rows(8);
    h.networks.forTask.mockReturnValue(okAsync(counted));
    h.networks.reconcile.mockReturnValue(okAsync(counted.slice(1)));

    const r = await create({ Name: "n" });

    expect(r.status, r.body).toBe(201);
    expect(h.networks.reconcile).toHaveBeenCalledWith(counted, expect.any(AbortSignal));
  });

  it("does not reconcile below the cap", async () => {
    h.networks.forTask.mockReturnValue(okAsync(rows(7)));

    await create({ Name: "n" });

    expect(h.networks.reconcile).not.toHaveBeenCalled();
  });

  it("answers unavailable when the reconcile fails, forwarding nothing", async () => {
    h.networks.forTask.mockReturnValue(okAsync(rows(8)));
    h.networks.reconcile.mockReturnValue(
      errAsync({ kind: "store_failed", cause: new Error("db") }),
    );

    const r = await create({ Name: "n" });

    h.expectRejected(r, 503, []);
  });

  it("counts a create admitted and not yet answered", async () => {
    h.networks.forTask.mockReturnValue(okAsync(rows(7)));
    const answer = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/networks/create") return API(req, res, raw);
      void answer.promise.then(() => API(req, res, raw));
    });
    const first = create({ Name: "first" });
    await vi.waitFor(() => expect(posted()).toEqual(["POST /networks/create"]));

    const second = await create({ Name: "second" });
    answer.resolve();

    expect(second.status, second.body).toBe(403);
    expect((await first).status).toBe(201);
    expect(posted()).toEqual(["POST /networks/create"]);
  });

  it("counts a container create against the child cap, not the network cap", async () => {
    h.networks.forTask.mockReturnValue(okAsync(rows(7)));
    const answer = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/containers/create") return API(req, res, raw);
      void answer.promise.then(() => API(req, res, raw));
    });
    const container = h.send("POST", "/containers/create", JSON.stringify({ Image: "alpine:3" }));
    await vi.waitFor(() => expect(posted()).toEqual(["POST /containers/create"]));

    const network = await create({ Name: "n" });
    answer.resolve();

    expect(network.status, network.body).toBe(201);
    expect((await container).status).toBe(201);
  });

  it("answers unavailable when the network rows cannot be read", async () => {
    h.networks.forTask.mockReturnValue(errAsync({ kind: "store_failed", cause: new Error("db") }));

    const r = await create({ Name: "n" });

    h.expectRejected(r, 503, []);
  });
});

describe("a network create whose client is gone during its checks", () => {
  it("sends nothing", async () => {
    const rowsRead = Promise.withResolvers<void>();
    h.networks.forTask.mockReturnValueOnce(
      new ResultAsync(
        rowsRead.promise.then(() => ok<ReadonlyArray<TaskNetworkRow>, StoreFailed>([])),
      ),
    );
    const body = JSON.stringify({ Name: "n" });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /networks/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    await vi.waitFor(() => expect(h.networks.forTask).toHaveBeenCalledTimes(1));

    client.destroy();
    await new Promise((resolve) => client.once("close", resolve));
    rowsRead.resolve();
    // A turn of the event loop admits the create, its last read done; teardown
    // then waits for it, so any send has been made by the time it returns.
    await new Promise((resolve) => setImmediate(resolve));
    await h.proxy.unregisterTask(TASK_ID);

    expect(posted()).toEqual([]);
    expect(h.networks.record).not.toHaveBeenCalled();
  });
});

describe("teardown and network creates", () => {
  it("waits for an admitted network create before it ends the socket", async () => {
    const answer = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/networks/create") return API(req, res, raw);
      void answer.promise.then(() => API(req, res, raw));
    });
    const sent = create({ Name: "n" });
    await vi.waitFor(() => expect(posted()).toEqual(["POST /networks/create"]));
    let tornDown = false;

    const teardown = h.proxy.unregisterTask(TASK_ID).then(() => {
      tornDown = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tornDown).toBe(false);
    answer.resolve();
    await teardown;

    expect((await sent).status).toBe(201);
    expect(h.networks.record).toHaveBeenCalledTimes(1);
  });
});
