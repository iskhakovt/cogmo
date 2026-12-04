import * as net from "node:net";
import { errAsync, okAsync } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { expectDefined, resolvesWithin } from "../../test/assertions.js";
import {
  COMPOSE_NETWORK_LABELS,
  COMPOSE_UP_NETWORK_REQUESTS,
  composeDownNetworkRequests,
  DOCKER_CLI_NETWORK_RM_REQUESTS,
} from "../../test/docker-network-requests.js";
import { BRIDGE_NETWORK, respondJson } from "../../test/fake-docker-daemon.js";
import {
  API,
  api,
  CHILD,
  containerId,
  message,
  OWN,
  OWN_NETWORK,
  OWN_NETWORK_ROW,
  RECORDED_BRIDGE,
  SALVAGE,
  SCOPE,
  SIBLING,
  TASK_ID,
  TASK_NETWORK,
  UNKNOWN_ID,
  useProxyHarness,
} from "../../test/proxy-harness.js";
import { TESTCONTAINERS_BRIDGE_CONNECT_REQUEST } from "../../test/testcontainers-requests.js";
import type { TaskNetworkRow } from "./types.js";

const h = useProxyHarness();

/** A row of the task's whose network the daemon no longer has. */
const GONE_ROW: TaskNetworkRow = {
  id: "019d0000-0000-7000-8000-00000000e002",
  dockerId: containerId("5c"),
};

describe("network connect and disconnect", () => {
  const BRIDGE_REFS = [
    ["by name", "bridge"],
    ["by id", BRIDGE_NETWORK.id],
    ["by id prefix", BRIDGE_NETWORK.id.slice(0, 12)],
  ];

  it.each(BRIDGE_REFS)(
    "forwards an owned container's connect to bridge %s with both refs rewritten",
    async (_label, ref) => {
      const r = await h.send(
        "POST",
        `/networks/${ref}/connect`,
        JSON.stringify({ Container: "cogmo-task-own", EndpointConfig: { Aliases: [] } }),
      );

      expect(r.status, r.body).toBe(200);
      const forwarded = expectDefined(h.daemon.requests().at(-1), "connect");
      expect(`${forwarded.method} ${forwarded.url}`).toBe(
        `POST /networks/${BRIDGE_NETWORK.id}/connect`,
      );
      expect(JSON.parse(forwarded.body)).toEqual({
        Container: OWN.id,
        EndpointConfig: { Aliases: [] },
      });
    },
  );

  it("forwards the rebuilt connect body as JSON whatever content type the client sent", async () => {
    const r = await h.send(
      "POST",
      "/networks/bridge/connect",
      JSON.stringify({ Container: "cogmo-task-own" }),
      { "content-type": "application/x-www-form-urlencoded" },
    );

    expect(r.status, r.body).toBe(200);
    const forwarded = expectDefined(h.daemon.requests().at(-1), "connect");
    expect(forwarded.headers["content-type"]).toBe("application/json");
  });

  it.each([
    ["connect", "/own-child"],
    ["disconnect", "/own-child"],
  ])(
    "resolves a %s body's Container written as docker inspect prints a name, %s",
    async (op, ref) => {
      const r = await h.send("POST", `/networks/bridge/${op}`, JSON.stringify({ Container: ref }));

      expect(r.status, r.body).toBe(200);
      const forwarded = expectDefined(h.daemon.requests().at(-1), op);
      expect(forwarded.url).toBe(`/networks/${BRIDGE_NETWORK.id}/${op}`);
      expect(JSON.parse(forwarded.body)).toEqual({ Container: CHILD.id });
    },
  );

  it("forwards a disconnect sent as a form as JSON, with the full id and Force", async () => {
    const r = await h.send(
      "POST",
      "/networks/bridge/disconnect",
      JSON.stringify({ Container: "cogmo-task-own", Force: true }),
      { "content-type": "application/x-www-form-urlencoded" },
    );

    expect(r.status, r.body).toBe(200);
    const forwarded = expectDefined(h.daemon.requests().at(-1), "disconnect");
    expect(forwarded.url).toBe(`/networks/${BRIDGE_NETWORK.id}/disconnect`);
    expect(forwarded.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(forwarded.body)).toEqual({ Container: OWN.id, Force: true });
  });

  it("forwards an owned container's disconnect from bridge with Force", async () => {
    const r = await h.send(
      "POST",
      "/networks/bridge/disconnect",
      JSON.stringify({ Container: OWN.id.slice(0, 12), Force: true }),
    );

    expect(r.status, r.body).toBe(200);
    const forwarded = expectDefined(h.daemon.requests().at(-1), "disconnect");
    expect(`${forwarded.method} ${forwarded.url}`).toBe(
      `POST /networks/${BRIDGE_NETWORK.id}/disconnect`,
    );
    expect(JSON.parse(forwarded.body)).toEqual({ Container: OWN.id, Force: true });
  });

  it("forwards the recorded testcontainers port-forwarder connect to bridge", async () => {
    h.daemon.setResponder(api([RECORDED_BRIDGE]));
    const req = TESTCONTAINERS_BRIDGE_CONNECT_REQUEST;

    const r = await h.send(req.method, req.path, req.body, { ...req.headers });

    expect(r.status, r.body).toBe(200);
    const forwarded = expectDefined(h.daemon.requests().at(-1), "connect");
    expect(`${forwarded.method} ${forwarded.url}`).toBe(`${req.method} ${req.path}`);
    expect(JSON.parse(forwarded.body)).toEqual(JSON.parse(req.body));
  });

  it.each([
    ["a sibling task's network", "task-net"],
    ["the host network", "host"],
    ["a missing network", "no-such-net"],
  ])("answers 404 to a connect to %s, in the daemon's wording", async (_label, ref) => {
    const r = await h.send(
      "POST",
      `/networks/${ref}/connect`,
      JSON.stringify({ Container: "cogmo-task-own" }),
    );

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`network ${ref} not found`);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it.each([
    ["connect", "own-net"],
    ["disconnect", OWN_NETWORK.id.slice(0, 12)],
  ])(
    "forwards an owned container's %s on an owned network %s with both refs rewritten",
    async (op, ref) => {
      const r = await h.send(
        "POST",
        `/networks/${ref}/${op}`,
        JSON.stringify({ Container: CHILD.name }),
      );

      expect(r.status, r.body).toBe(200);
      const forwarded = expectDefined(h.daemon.requests().at(-1), op);
      expect(`${forwarded.method} ${forwarded.url}`).toBe(`POST /networks/${OWN_NETWORK.id}/${op}`);
      expect(JSON.parse(forwarded.body)).toEqual({ Container: CHILD.id });
    },
  );

  it.each([
    ["/v1.44", 200],
    ["/v1.43", 403],
  ])(
    "keeps the version prefix %s on a disconnect, or denies it below the floor",
    async (prefix, status) => {
      const r = await h.send(
        "POST",
        `${prefix}/networks/bridge/disconnect`,
        JSON.stringify({ Container: "cogmo-task-own" }),
      );

      expect(r.status, r.body).toBe(status);
      const posts = h.received().filter((line) => line.startsWith("POST"));
      expect(posts).toEqual(
        status === 200 ? [`POST ${prefix}/networks/${BRIDGE_NETWORK.id}/disconnect`] : [],
      );
    },
  );

  it("answers 404 to a disconnect from a missing network, forwarding nothing", async () => {
    const r = await h.send(
      "POST",
      "/networks/no-such-net/disconnect",
      JSON.stringify({ Container: "cogmo-task-own" }),
    );

    expect(r.status, r.body).toBe(404);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("denies a bridge disconnect body that sets EndpointConfig, before any lookup", async () => {
    const r = await h.send(
      "POST",
      "/networks/bridge/disconnect",
      JSON.stringify({ Container: "cogmo-task-own", EndpointConfig: { Aliases: ["x"] } }),
    );

    h.expectRejected(r, 403, []);
  });

  it.each(["../cogmo-task-own", "./cogmo-task-own", "//cogmo-task-own", "a//b", "x/.."])(
    "answers 404 to a body Container %j before any lookup",
    async (ref) => {
      const r = await h.send(
        "POST",
        "/networks/bridge/connect",
        JSON.stringify({ Container: ref }),
      );

      h.expectRejected(r, 404, []);
      expect(message(r)).toBe(`No such container: ${ref}`);
    },
  );

  it("answers 404 to a bridge connect of the task's salvage container", async () => {
    const r = await h.send(
      "POST",
      "/networks/bridge/connect",
      JSON.stringify({ Container: SALVAGE.name }),
    );

    expect(r.status, r.body).toBe(404);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("answers 404 to a disconnect from a network the task does not own", async () => {
    const r = await h.send(
      "POST",
      "/networks/task-net/disconnect",
      JSON.stringify({ Container: "cogmo-task-own" }),
    );

    expect(r.status, r.body).toBe(404);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("answers unavailable when the daemon has no bridge network", async () => {
    h.daemon.setResponder(api([TASK_NETWORK]));

    const r = await h.send(
      "POST",
      "/networks/task-net/connect",
      JSON.stringify({ Container: "cogmo-task-own" }),
    );

    expect(r.status, r.body).toBe(503);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("answers unavailable when the network resolve fails", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.method === "GET" && req.url.startsWith("/networks/")
        ? respondJson(res, 500, { message: "boom" })
        : API(req, res, raw),
    );

    const r = await h.send(
      "POST",
      "/networks/bridge/connect",
      JSON.stringify({ Container: "cogmo-task-own" }),
    );

    expect(r.status, r.body).toBe(503);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("answers unavailable when the network resolve fails while bridge resolves", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.method === "GET" && req.url === "/networks/task-net"
        ? respondJson(res, 500, { message: "boom" })
        : API(req, res, raw),
    );

    const r = await h.send(
      "POST",
      "/networks/task-net/connect",
      JSON.stringify({ Container: "cogmo-task-own" }),
    );

    expect(r.status, r.body).toBe(503);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it("answers 400 to a connect body without a Container", async () => {
    const r = await h.send("POST", "/networks/bridge/connect", JSON.stringify({}));

    h.expectRejected(r, 400, []);
  });

  it.each([
    ["connect", SIBLING.name],
    ["disconnect", SIBLING.id],
    ["connect", UNKNOWN_ID],
  ])("answers 404 to a bridge %s of a container the task does not own", async (op, ref) => {
    const r = await h.send("POST", `/networks/bridge/${op}`, JSON.stringify({ Container: ref }));

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`No such container: ${ref}`);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  it.each([
    ["EndpointConfig.IPAMConfig", { IPAMConfig: { IPv4Address: "172.17.0.99" } }],
    ["EndpointConfig.Links", { Links: [`${SIBLING.name}:db`] }],
  ])("denies a connect body that sets %s", async (_label, endpoint) => {
    const r = await h.send(
      "POST",
      "/networks/bridge/connect",
      JSON.stringify({ Container: "cogmo-task-own", EndpointConfig: endpoint }),
    );

    expect(r.status, r.body).toBe(403);
    expect(h.received().filter((line) => line.startsWith("POST"))).toEqual([]);
  });
});

/** The daemon with `bridge` and the task's own network attached to `attached`. */
function withAttached(attached: Readonly<Record<string, { Name: string }>>) {
  return api([
    { ...BRIDGE_NETWORK, containers: attached },
    TASK_NETWORK,
    { ...OWN_NETWORK, labels: { "cogmo.root_task": TASK_ID }, containers: attached },
  ]);
}

const ATTACHED = {
  [OWN.id]: { Name: OWN.name },
  [CHILD.id]: { Name: CHILD.name },
  [SIBLING.id]: { Name: SIBLING.name },
  [SALVAGE.id]: { Name: SALVAGE.name },
};

const NetworkBodySchema = z.looseObject({
  Id: z.string(),
  Name: z.string(),
  Containers: z.record(z.string(), z.unknown()),
});

describe("network inspect", () => {
  it.each([
    ["by name", "own-net"],
    ["by id", OWN_NETWORK.id],
    ["by id prefix", OWN_NETWORK.id.slice(0, 12)],
  ])("forwards an owned network's inspect %s under its full id", async (_label, ref) => {
    const r = await h.send("GET", `/networks/${ref}?verbose=true`);

    expect(r.status, r.body).toBe(200);
    expect(h.received().at(-1)).toBe(`GET /networks/${OWN_NETWORK.id}?verbose=true`);
    expect(h.networks.forTask).toHaveBeenCalledWith(TASK_ID, SCOPE.instanceId);
  });

  it.each([
    ["the task's own network", "own-net"],
    ["bridge", "bridge"],
    ["bridge by id", BRIDGE_NETWORK.id],
  ])("cuts the Containers of %s to the task's own containers", async (_label, ref) => {
    h.daemon.setResponder(withAttached(ATTACHED));

    const r = await h.send("GET", `/networks/${ref}`);

    expect(r.status, r.body).toBe(200);
    const body = NetworkBodySchema.parse(JSON.parse(r.body));
    expect(Object.keys(body.Containers).sort()).toEqual([CHILD.id, OWN.id].sort());
    expect(r.headers["content-length"]).toBe(String(Buffer.byteLength(r.body)));
  });

  it.each([
    ["a sibling task's network", "task-net"],
    ["the host network", "host"],
    ["a missing network", "no-such-net"],
  ])("answers 404 to an inspect of %s, forwarding nothing", async (_label, ref) => {
    const r = await h.send("GET", `/networks/${ref}`);

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`network ${ref} not found`);
    expect(h.received().filter((line) => line !== `GET /networks/${ref}`)).toEqual(
      ref === "no-such-net" ? [] : ["GET /networks/bridge"],
    );
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });

  it("answers an ambiguous id prefix the daemon's 404 wording", async () => {
    const r = await h.send("GET", "/networks/5");

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe("network 5 not found");
  });

  it("moves a row whose exact id the daemon no longer has to gone, answering 404", async () => {
    h.networks.forTask.mockReturnValue(okAsync([OWN_NETWORK_ROW, GONE_ROW]));

    const r = await h.send("GET", `/networks/${GONE_ROW.dockerId}`);

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`network ${GONE_ROW.dockerId} not found`);
    expect(h.networks.reaped).toHaveBeenCalledWith(GONE_ROW, "gone");
    expect(h.received()).toEqual([`GET /networks/${GONE_ROW.dockerId}`]);
  });

  it("moves nothing on a 404 for a prefix of a row's id", async () => {
    h.networks.forTask.mockReturnValue(okAsync([OWN_NETWORK_ROW, GONE_ROW]));

    const r = await h.send("GET", `/networks/${GONE_ROW.dockerId.slice(0, 12)}`);

    expect(r.status, r.body).toBe(404);
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });

  it("answers unavailable when the network rows cannot be read, before any lookup", async () => {
    h.networks.forTask.mockReturnValue(errAsync({ kind: "store_failed", cause: new Error("db") }));

    const r = await h.send("GET", "/networks/own-net");

    h.expectRejected(r, 503, []);
  });

  it("answers unavailable to an inspect reply that is not a network, writing nothing", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== `/networks/${OWN_NETWORK.id}`) return API(req, res, raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[1, 2]");
    });

    const r = await h.send("GET", "/networks/own-net");

    expect(r.status, r.body).toBe(503);
    expect(r.body).not.toContain("[1, 2]");
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });
});

describe("network remove", () => {
  it.each([
    ["by name", "own-net"],
    ["by id", OWN_NETWORK.id],
  ])(
    "forwards an owned network's DELETE %s under its full id and records removed_by_task",
    async (_label, ref) => {
      const r = await h.send("DELETE", `/networks/${ref}`);

      expect(r.status, r.body).toBe(204);
      expect(h.received().at(-1)).toBe(`DELETE /networks/${OWN_NETWORK.id}`);
      expect(h.networks.reaped).toHaveBeenCalledWith(OWN_NETWORK_ROW, "removed_by_task");
    },
  );

  it("records gone when the daemon answers the DELETE 404", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.method === "DELETE"
        ? respondJson(res, 404, { message: `network ${OWN_NETWORK.id} not found` })
        : API(req, res, raw),
    );

    const r = await h.send("DELETE", "/networks/own-net");

    expect(r.status, r.body).toBe(404);
    expect(h.networks.reaped).toHaveBeenCalledWith(OWN_NETWORK_ROW, "gone");
  });

  it("relays the daemon's 403 for a network with active endpoints and writes nothing", async () => {
    h.daemon.setResponder(withAttached(ATTACHED));

    const r = await h.send("DELETE", "/networks/own-net");

    expect(r.status, r.body).toBe(403);
    expect(message(r)).toContain("has active endpoints");
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });

  it("relays the daemon's answer when the removed_by_task write fails", async () => {
    h.networks.reaped.mockReturnValue(errAsync({ kind: "store_failed", cause: new Error("db") }));

    const r = await h.send("DELETE", "/networks/own-net");

    expect(r.status, r.body).toBe(204);
  });

  it.each(["bridge", BRIDGE_NETWORK.id])("denies a DELETE of bridge as %s", async (ref) => {
    const r = await h.send("DELETE", `/networks/${ref}`);

    expect(r.status, r.body).toBe(403);
    expect(h.received().filter((line) => line.startsWith("DELETE"))).toEqual([]);
  });

  it.each(["task-net", "host", "no-such-net"])(
    "answers 404 to a DELETE of %s, forwarding nothing",
    async (ref) => {
      const r = await h.send("DELETE", `/networks/${ref}`);

      expect(r.status, r.body).toBe(404);
      expect(message(r)).toBe(`network ${ref} not found`);
      expect(h.received().filter((line) => line.startsWith("DELETE"))).toEqual([]);
    },
  );

  it("moves a row whose exact id the daemon no longer has to gone, without a DELETE", async () => {
    h.networks.forTask.mockReturnValue(okAsync([OWN_NETWORK_ROW, GONE_ROW]));

    const r = await h.send("DELETE", `/networks/${GONE_ROW.dockerId}`);

    expect(r.status, r.body).toBe(404);
    expect(h.networks.reaped).toHaveBeenCalledWith(GONE_ROW, "gone");
    expect(h.received()).toEqual([`GET /networks/${GONE_ROW.dockerId}`]);
  });

  it("writes its row after a client that hung up once the DELETE was sent", async () => {
    const answer = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.method !== "DELETE") return API(req, res, raw);
      void answer.promise.then(() => API(req, res, raw));
    });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write("DELETE /networks/own-net HTTP/1.1\r\nHost: docker\r\n\r\n");
    await vi.waitFor(() => expect(h.received()).toContain(`DELETE /networks/${OWN_NETWORK.id}`));

    client.destroy();
    // Long enough for the proxy to see the connection close before the daemon answers.
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer.resolve();

    await vi.waitFor(() =>
      expect(h.networks.reaped).toHaveBeenCalledWith(OWN_NETWORK_ROW, "removed_by_task"),
    );
  });
});

describe("network daemon bounds", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Hold every request `matches` names unanswered; the rest go to the fake API. */
  function holding(matches: (method: string, url: string) => boolean): () => number {
    let held = 0;
    h.daemon.setResponder((req, res, raw) => {
      if (!matches(req.method ?? "", req.url ?? "")) return API(req, res, raw);
      held += 1;
    });
    return () => held;
  }

  it("answers unavailable to a network ref the daemon does not resolve within 5 seconds", async () => {
    const held = holding((method, url) => method === "GET" && url === "/networks/own-net");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let sent: ReturnType<typeof h.send>;
    try {
      sent = h.send("GET", "/networks/own-net");
      await vi.waitFor(() => expect(held()).toBe(1));
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }

    const r = await resolvesWithin(sent, 2_500, "the inspect's answer");

    expect(r.status, r.body).toBe(503);
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });

  it("answers 502 to an owned network DELETE the daemon does not answer within 30 seconds, writing nothing", async () => {
    const held = holding((method) => method === "DELETE");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let sent: ReturnType<typeof h.send>;
    try {
      sent = h.send("DELETE", "/networks/own-net");
      await vi.waitFor(() => expect(held()).toBe(1));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(h.received()).toContain(`DELETE /networks/${OWN_NETWORK.id}`);
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }

    const r = await resolvesWithin(sent, 2_500, "the DELETE's answer");

    expect(r.status, r.body).toBe(502);
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });

  /** Answer every request `matches` names with `status` and a body that never comes. */
  /**
   * Answer every request `matches` names with `status` and a body that never
   * comes; `held` counts them, and `open` says whether every such daemon
   * connection is still open.
   */
  function stalling(
    status: number,
    matches: (method: string, url: string) => boolean,
  ): { held: () => number; open: () => boolean } {
    const sockets: net.Socket[] = [];
    h.daemon.setResponder((req, res, raw) => {
      if (!matches(req.method ?? "", req.url ?? "")) return API(req, res, raw);
      sockets.push(raw.socket);
      res.writeHead(status, { "content-type": "application/json", "content-length": "64" });
      res.flushHeaders();
    });
    return {
      held: () => sockets.length,
      open: () => sockets.every((socket) => !socket.destroyed),
    };
  }

  it("answers 502 to a DELETE whose 404 body stalls past 30 seconds, its row moved by the status", async () => {
    const { held } = stalling(404, (method) => method === "DELETE");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let sent: ReturnType<typeof h.send>;
    try {
      sent = h.send("DELETE", "/networks/own-net");
      await vi.waitFor(() => expect(held()).toBe(1));
      // The row follows the status line, so the proxy has the headers.
      await vi.waitFor(() =>
        expect(h.networks.reaped).toHaveBeenCalledWith(OWN_NETWORK_ROW, "gone"),
      );
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }

    const r = await resolvesWithin(sent, 2_500, "the DELETE's answer");

    expect(r.status, r.body).toBe(502);
  });

  it("leaves a forward with no deadline waiting on a stalled body, its connection open", async () => {
    const { held, open } = stalling(
      200,
      (method, url) => method === "GET" && url === `/networks/${OWN_NETWORK.id}`,
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let outcome: "pending" | "answered" | "rejected" = "pending";
    try {
      // The harness's teardown resets the still-open request after the test.
      h.send("GET", "/networks/own-net").then(
        () => {
          outcome = "answered";
        },
        () => {
          outcome = "rejected";
        },
      );
      await vi.waitFor(() => expect(held()).toBe(1));
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(outcome).toBe("pending");
    expect(open()).toBe(true);
  });
});

describe("network list", () => {
  it("keeps only the task's own networks and bridge, each cut to the task's containers", async () => {
    h.daemon.setResponder(withAttached(ATTACHED));

    const r = await h.send("GET", "/networks");

    expect(r.status, r.body).toBe(200);
    const listed = z.array(NetworkBodySchema).parse(JSON.parse(r.body));
    expect(listed.map((n) => n.Name).sort()).toEqual(["bridge", "own-net"]);
    for (const network of listed) {
      expect(Object.keys(network.Containers).sort()).toEqual([CHILD.id, OWN.id].sort());
    }
    expect(h.received()).toEqual(["GET /networks"]);
  });

  it("keeps the owned networks a label-filtered list returned, without adding bridge", async () => {
    h.daemon.setResponder(withAttached(ATTACHED));
    const filters = encodeURIComponent(JSON.stringify({ label: { "cogmo.root_task": true } }));

    const r = await h.send("GET", `/networks?filters=${filters}`);

    expect(r.status, r.body).toBe(200);
    const listed = z.array(NetworkBodySchema).parse(JSON.parse(r.body));
    expect(listed.map((n) => n.Id)).toEqual([OWN_NETWORK.id]);
  });

  it("answers unavailable when the daemon's list is not a JSON list", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.url === "/networks" ? respondJson(res, 200, { not: "a list" }) : API(req, res, raw),
    );

    const r = await h.send("GET", "/networks");

    expect(r.status, r.body).toBe(503);
  });
});

describe("recorded network clients", () => {
  const COMPOSE_NETWORK = {
    id: containerId("c0"),
    name: "capproj_backend",
    labels: COMPOSE_NETWORK_LABELS,
  };
  const COMPOSE_ROW: TaskNetworkRow = {
    id: "019d0000-0000-7000-8000-00000000e0c0",
    dockerId: COMPOSE_NETWORK.id,
  };
  const CLI_NETWORK = { id: containerId("c1"), name: "capnet-cli" };
  const CLI_ROW: TaskNetworkRow = {
    id: "019d0000-0000-7000-8000-00000000e0c1",
    dockerId: CLI_NETWORK.id,
  };

  async function replay(req: {
    method: string;
    path: string;
    headers: Readonly<Record<string, string>>;
    body?: string;
  }) {
    return h.send(req.method, req.path, req.body, { ...req.headers });
  }

  it("passes compose up's list and pre-create inspect, moving nothing", async () => {
    h.daemon.setResponder(api([BRIDGE_NETWORK]));
    const [list, inspect] = COMPOSE_UP_NETWORK_REQUESTS;

    const listed = await replay(list);
    const missing = await replay(inspect);

    expect(listed.status, listed.body).toBe(200);
    expect(JSON.parse(listed.body)).toEqual([]);
    expect(missing.status, missing.body).toBe(404);
    expect(message(missing)).toBe("network capproj_backend not found");
    expect(h.networks.reaped).not.toHaveBeenCalled();
  });

  it("passes compose down: the labelled list keeps the network, removed by full id", async () => {
    h.daemon.setResponder(api([BRIDGE_NETWORK, COMPOSE_NETWORK]));
    h.networks.forTask.mockReturnValue(okAsync([COMPOSE_ROW]));
    const [list, inspect, remove] = composeDownNetworkRequests(COMPOSE_NETWORK.id);

    const listed = await replay(list);
    const inspected = await replay(inspect);
    const removed = await replay(remove);

    expect(listed.status, listed.body).toBe(200);
    expect(
      z
        .array(NetworkBodySchema)
        .parse(JSON.parse(listed.body))
        .map((n) => n.Id),
    ).toEqual([COMPOSE_NETWORK.id]);
    expect(inspected.status, inspected.body).toBe(200);
    expect(removed.status, removed.body).toBe(204);
    expect(h.received().at(-1)).toBe(`DELETE /v1.56/networks/${COMPOSE_NETWORK.id}`);
    expect(h.networks.reaped).toHaveBeenCalledWith(COMPOSE_ROW, "removed_by_task");
  });

  it("passes docker network rm by name, removing under the full id", async () => {
    h.daemon.setResponder(api([BRIDGE_NETWORK, CLI_NETWORK]));
    h.networks.forTask.mockReturnValue(okAsync([CLI_ROW]));
    const [inspect, remove] = DOCKER_CLI_NETWORK_RM_REQUESTS;

    const inspected = await replay(inspect);
    const removed = await replay(remove);

    expect(inspected.status, inspected.body).toBe(200);
    expect(removed.status, removed.body).toBe(204);
    expect(h.received().at(-1)).toBe(`DELETE /v1.56/networks/${CLI_NETWORK.id}`);
    expect(h.networks.reaped).toHaveBeenCalledWith(CLI_ROW, "removed_by_task");
  });
});
