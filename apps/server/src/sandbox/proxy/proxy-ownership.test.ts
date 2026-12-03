import * as net from "node:net";
import { errAsync, okAsync } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { expectDefined, resolvesWithin } from "../../test/assertions.js";
import { requestOverSocket, respondJson } from "../../test/fake-docker-daemon.js";
import {
  API,
  CHILD,
  CHILD_ROW,
  COGMO_OWN,
  message,
  OWN,
  RECORDED,
  resolveOf,
  SALVAGE,
  SALVAGE_ROW,
  SIBLING,
  SIBLING_SCOPE,
  TASK_ID,
  TASK_ROWS,
  UNKNOWN_ID,
  upgradeRequest,
  upgradeRequestWith,
  useProxyHarness,
} from "../../test/proxy-harness.js";
import {
  TESTCONTAINERS_CONTAINER_REQUESTS,
  TESTCONTAINERS_EXEC_REQUESTS,
} from "../../test/testcontainers-requests.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const ExecCreatedSchema = z.object({ Id: z.string() });

const h = useProxyHarness();

describe("container ownership", () => {
  it.each([
    ["GET", "/containers/cogmo-task-own/json", `/containers/${OWN.id}/json`],
    ["GET", "/v1.44/containers/cogmo-task-own/json", `/v1.44/containers/${OWN.id}/json`],
    ["GET", "/containers/cogmo-task-own/top?ps_args=aux", `/containers/${OWN.id}/top?ps_args=aux`],
    [
      "GET",
      "/containers/cogmo-task-own/logs?stdout=true&tail=-1",
      `/containers/${OWN.id}/logs?stdout=true&tail=-1`,
    ],
    [
      "GET",
      "/containers/cogmo-task-own/stats?stream=false",
      `/containers/${OWN.id}/stats?stream=false`,
    ],
    ["GET", "/containers/cogmo-task-own/changes", `/containers/${OWN.id}/changes`],
    ["GET", "/containers/cogmo-task-own/export", `/containers/${OWN.id}/export`],
    [
      "GET",
      "/containers/cogmo-task-own/archive?path=%2Fetc",
      `/containers/${OWN.id}/archive?path=%2Fetc`,
    ],
    [
      "HEAD",
      "/containers/cogmo-task-own/archive?path=%2Fetc",
      `/containers/${OWN.id}/archive?path=%2Fetc`,
    ],
    [
      "POST",
      "/containers/cogmo-task-own/wait?condition=not-running",
      `/containers/${OWN.id}/wait?condition=not-running`,
    ],
    [
      "POST",
      "/containers/cogmo-task-own/resize?h=24&w=80",
      `/containers/${OWN.id}/resize?h=24&w=80`,
    ],
    [
      "POST",
      "/containers/cogmo-task-own/attach?stream=1&stdout=1",
      `/containers/${OWN.id}/attach?stream=1&stdout=1`,
    ],
    [
      "GET",
      "/containers/cogmo-task-own/attach/ws?stream=1",
      `/containers/${OWN.id}/attach/ws?stream=1`,
    ],
    ["PUT", "/containers/own-child/archive?path=%2F", `/containers/${CHILD.id}/archive?path=%2F`],
    ["POST", "/containers/own-child/start", `/containers/${CHILD.id}/start`],
    ["POST", "/containers/own-child/stop?t=0", `/containers/${CHILD.id}/stop?t=0`],
    ["POST", "/containers/own-child/restart", `/containers/${CHILD.id}/restart`],
    ["POST", "/containers/own-child/kill?signal=KILL", `/containers/${CHILD.id}/kill?signal=KILL`],
    ["POST", "/containers/own-child/pause", `/containers/${CHILD.id}/pause`],
    ["POST", "/containers/own-child/unpause", `/containers/${CHILD.id}/unpause`],
    [
      "POST",
      "/containers/own-child/rename?name=other",
      `/containers/${CHILD.id}/rename?name=other`,
    ],
    ["DELETE", "/containers/own-child?force=true", `/containers/${CHILD.id}?force=true&v=true`],
  ])("forwards %s %s under the full id", async (method, path, forwarded) => {
    const r = await h.send(method, path);

    expect(r.status, r.body).toBe(200);
    const ref = path.includes("own-child") ? "own-child" : "cogmo-task-own";
    expect(h.received()).toEqual([resolveOf(ref), `${method} ${forwarded}`]);
  });

  it.each([
    ["no query", "", "?v=true"],
    ["v=false", "?v=false", "?v=true"],
    ["v=0 twice beside force", "?v=0&force=1&v=0", "?v=true&force=1"],
  ])("forwards a child DELETE with v=true: %s", async (_label, query, forwarded) => {
    const r = await h.send("DELETE", `/containers/own-child${query}`);

    expect(r.status, r.body).toBe(200);
    expect(h.received()).toEqual([
      resolveOf("own-child"),
      `DELETE /containers/${CHILD.id}${forwarded}`,
    ]);
  });

  it.each([
    // docker-py and testcontainers-python
    ["?v=True&link=False&force=True", "?v=true&link=False&force=True"],
    ["?link=0", "?link=0&v=true"],
    ["?link=no", "?link=no&v=true"],
    ["?link=NONE", "?link=NONE&v=true"],
    ["?link=", "?link=&v=true"],
    ["?link=%20false%20", "?link=+false+&v=true"],
    ["?link=0&link=1", "?link=0&link=1&v=true"],
  ])(
    "forwards a child DELETE whose link value is false, as the daemon reads it: %s",
    async (query, forwarded) => {
      const r = await h.send("DELETE", `/containers/own-child${query}`);

      expect(r.status, r.body).toBe(200);
      expect(h.received()).toEqual([
        resolveOf("own-child"),
        `DELETE /containers/${CHILD.id}${forwarded}`,
      ]);
    },
  );

  it.each([
    "?link=true",
    "?link=True",
    "?link=1",
    "?link=yes",
    "?link=x",
    "?force=1&link=1",
    "?link=1&link=0",
  ])(
    "denies a child DELETE whose link value is true, as the daemon reads it: %s",
    async (query) => {
      const r = await h.send("DELETE", `/containers/own-child${query}`);

      h.expectRejected(r, 403, []);
      expect(message(r)).toContain("link");
    },
  );

  it.each([
    ["no body", undefined],
    ["an empty JSON object, as the Ruby docker-api client sends", "{}"],
    ["null", "null"],
  ])("forwards a child start with %s, with no body", async (_label, body) => {
    const r = await h.send("POST", "/containers/own-child/start", body);

    expect(r.status, r.body).toBe(200);
    expect(h.received()).toEqual([resolveOf("own-child"), `POST /containers/${CHILD.id}/start`]);
    expect(h.daemon.requests().at(-1)?.body).toBe("");
  });

  it.each([
    ["a pre-1.24 HostConfig", JSON.stringify({ HostConfig: { Privileged: true } })],
    ["whitespace alone", "   "],
    ["a list", "[]"],
    ["a string", '"x"'],
    ["text that is not JSON", "x"],
  ])("denies a child start with a body that is %s", async (_label, body) => {
    const r = await h.send("POST", "/containers/own-child/start", body);

    h.expectRejected(r, 403, []);
  });

  it("forwards an attach without Upgrade with its JSON body byte for byte", async () => {
    const body = '{ "Detach" : false,\n  "Tty": true }';

    const r = await h.send("POST", "/containers/cogmo-task-own/attach?stream=1", body, {
      "content-type": "application/json",
    });

    expect(r.status, r.body).toBe(200);
    const attach = expectDefined(h.daemon.requests().at(-1), "the attach");
    expect(attach.url).toBe(`/containers/${OWN.id}/attach?stream=1`);
    expect(attach.body).toBe(body);
  });

  it("forwards an exec create under the container's full id", async () => {
    const r = await h.send(
      "POST",
      "/containers/cogmo-task-own/exec",
      JSON.stringify({ Cmd: ["id"] }),
    );

    expect(r.status, r.body).toBe(201);
    expect(h.received()).toEqual([resolveOf("cogmo-task-own"), `POST /containers/${OWN.id}/exec`]);
  });

  it.each([
    ["a unique id prefix", "1a00"],
    ["the full id", OWN.id],
    ["a name", "cogmo-task-own"],
  ])("resolves %s", async (_label, ref) => {
    const r = await h.send("GET", `/containers/${ref}/json`);

    expect(r.status, r.body).toBe(200);
    expect(h.received()).toEqual([resolveOf(ref), `GET /containers/${OWN.id}/json`]);
  });

  it("forwards the canonical path and the re-serialised query, not the raw target", async () => {
    const r = await h.send("GET", "//containers/./cogmo-task-own//json?size=1&x=a%20b&x=c");

    expect(r.status, r.body).toBe(200);
    expect(h.received().at(-1)).toBe(`GET /containers/${OWN.id}/json?size=1&x=a+b&x=c`);
  });

  describe.each([
    ["a sibling task's container", SIBLING.name],
    ["a sibling task's container by id", SIBLING.id],
    ["Cogmo's own container", COGMO_OWN.id],
    ["an unknown id", UNKNOWN_ID],
    ["an ambiguous prefix", "4"],
  ])("%s", (_label, ref) => {
    it.each([
      ["GET", `/containers/${ref}/json`],
      ["GET", `/containers/${ref}/logs`],
      ["POST", `/containers/${ref}/kill`],
      ["POST", `/containers/${ref}/attach`],
      ["PUT", `/containers/${ref}/archive?path=%2F`],
      ["DELETE", `/containers/${ref}`],
    ])("gets the daemon's 404 on %s %s", async (method, path) => {
      const r = await h.send(method, path);

      h.expectRejected(r, 404, [resolveOf(ref)]);
      expect(message(r)).toBe(`No such container: ${ref}`);
    });

    it("gets the daemon's 404 on an exec create", async () => {
      const r = await h.send("POST", `/containers/${ref}/exec`, JSON.stringify({ Cmd: ["id"] }));

      h.expectRejected(r, 404, [resolveOf(ref)]);
      expect(message(r)).toBe(`No such container: ${ref}`);
    });
  });

  it.each([
    ["POST", "start"],
    ["POST", "stop"],
    ["POST", "restart"],
    ["POST", "kill"],
    ["POST", "pause"],
    ["POST", "unpause"],
    ["POST", "rename?name=x"],
  ])("denies %s /containers/{id}/%s on the task's own container", async (method, action) => {
    const r = await h.send(method, `/containers/cogmo-task-own/${action}`);

    h.expectRejected(r, 403, [resolveOf("cogmo-task-own")]);
  });

  it.each([
    ["DELETE", "/containers/cogmo-task-own?force=true"],
    ["PUT", "/containers/cogmo-task-own/archive?path=%2Fworkspace"],
  ])("denies %s %s on the task's own container", async (method, path) => {
    const r = await h.send(method, path);

    h.expectRejected(r, 403, [resolveOf("cogmo-task-own")]);
  });

  it("answers unavailable when the store read fails, before asking the daemon", async () => {
    h.rows.forTask.mockReturnValue(
      errAsync({ kind: "store_failed", cause: new Error("connection refused") }),
    );

    const r = await h.send("GET", "/containers/cogmo-task-own/json");

    h.expectRejected(r, 503, []);
    expect(message(r)).not.toContain("connection refused");
  });

  it.each([
    ["no rows", []],
    ["only a salvage row and a child, its own row reaped", [SALVAGE_ROW, CHILD_ROW]],
  ])("answers unavailable while the task's own row is missing: %s", async (_label, taskRows) => {
    h.rows.forTask.mockReturnValue(okAsync(taskRows));

    const r = await h.send("GET", "/containers/cogmo-task-own/json");

    h.expectRejected(r, 503, []);
    expect(message(r)).toContain("the task container has no live row");
  });

  it("answers 404 to a child the daemon still has whose row is reaped", async () => {
    h.rows.forTask.mockReturnValue(okAsync(TASK_ROWS.filter((row) => row.id !== CHILD_ROW.id)));

    const r = await h.send("GET", `/containers/${CHILD.name}/json`);

    h.expectRejected(r, 404, [resolveOf(CHILD.name)]);
    expect(message(r)).toBe(`No such container: ${CHILD.name}`);
  });

  it("anchors ownership to the scope's own row, not to the task id a salvage row shares", async () => {
    const r = await h.send("GET", `/containers/${SALVAGE.name}/json`);

    h.expectRejected(r, 404, [resolveOf(SALVAGE.name)]);
    expect(message(r)).toBe(`No such container: ${SALVAGE.name}`);
  });

  it("answers 500 and logs a check that throws", async () => {
    h.rows.forTask.mockImplementation(() => {
      throw new Error("a bug in the row reader");
    });

    const r = await h.send("GET", "/containers/cogmo-task-own/json");

    h.expectRejected(r, 500, []);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK_ID, path: "/containers/cogmo-task-own/json" }),
      "proxy request failed",
    );
  });

  it("answers unavailable when the daemon resolve fails", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.url.endsWith("/json") && req.url.startsWith("/containers/")
        ? respondJson(res, 500, { message: "boom" })
        : API(req, res, raw),
    );

    const r = await h.send("GET", "/containers/cogmo-task-own/json");

    h.expectRejected(r, 503, [resolveOf("cogmo-task-own")]);
  });

  it.each(TESTCONTAINERS_CONTAINER_REQUESTS)(
    "forwards the recorded testcontainers $label on an owned container",
    async ({ method, path, headers, body }) => {
      const r = await h.send(method, path, body, { ...headers });

      expect(r.status, r.body).toBe(200);
      expect(h.received()).toEqual([resolveOf(RECORDED.id), `${method} ${path}`]);
    },
  );
});

describe("exec ownership", () => {
  async function createExec(ref: string, on: string): Promise<string> {
    const r = await requestOverSocket(on, {
      method: "POST",
      path: `/containers/${ref}/exec`,
      body: JSON.stringify({ Cmd: ["id"] }),
    });
    expect(r.status, r.body).toBe(201);
    return ExecCreatedSchema.parse(JSON.parse(r.body)).Id;
  }

  it.each([
    ["GET", "json", ""],
    ["POST", "resize", "?h=24&w=80"],
    ["POST", "start", ""],
  ])("forwards %s /exec/{id}/%s for an exec this socket created", async (method, action, query) => {
    const id = await createExec("cogmo-task-own", h.socket);

    const r = await h.send(method, `/exec/${id}/${action}${query}`);

    expect(r.status, r.body).toBe(200);
    expect(h.received().at(-1)).toBe(`${method} /exec/${id}/${action}${query}`);
  });

  it.each([
    ["GET", "json"],
    ["POST", "resize"],
    ["POST", "start"],
  ])(
    "answers 404 to %s /exec/{id}/%s for an exec the socket did not create",
    async (method, action) => {
      const id = "e".repeat(64);

      const r = await h.send(method, `/exec/${id}/${action}`);

      h.expectRejected(r, 404, []);
      expect(message(r)).toBe(`No such exec instance: ${id}`);
    },
  );

  it("forwards the recorded testcontainers exec create and inspect", async () => {
    const { create, inspect } = TESTCONTAINERS_EXEC_REQUESTS;
    const created = await h.send(create.method, create.path, create.body, { ...create.headers });
    expect(created.status, created.body).toBe(201);
    const id = ExecCreatedSchema.parse(JSON.parse(created.body)).Id;

    const path = inspect.path.replace("{id}", id);
    const r = await h.send(inspect.method, path, undefined, { ...inspect.headers });

    expect(r.status, r.body).toBe(200);
    expect(h.received()).toEqual([
      resolveOf(RECORDED.id),
      `${create.method} ${create.path}`,
      `${inspect.method} ${path}`,
    ]);
  });

  it("records no exec from a create the daemon refused, even one naming an id", async () => {
    const id = "f".repeat(64);
    h.daemon.setResponder((req, res, raw) =>
      req.method === "POST" && req.url.endsWith("/exec")
        ? respondJson(res, 409, { Id: id, message: "container is not running" })
        : API(req, res, raw),
    );

    const r = await h.send(
      "POST",
      "/containers/cogmo-task-own/exec",
      JSON.stringify({ Cmd: ["id"] }),
    );
    expect(r.status, r.body).toBe(409);
    expect(message(r)).toBe("container is not running");
    const before = h.received();

    const inspect = await h.send("GET", `/exec/${id}/json`);

    expect(inspect.status, inspect.body).toBe(404);
    expect(h.received()).toEqual(before);
  });

  it("answers daemon_failed to an exec create reply the daemon cut short", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (!(req.method === "POST" && req.url.endsWith("/exec"))) return API(req, res, raw);
      res.writeHead(201, { "content-type": "application/json", "content-length": "100" });
      res.write('{"Id":', () => res.destroy());
    });

    const r = await h.send(
      "POST",
      "/containers/cogmo-task-own/exec",
      JSON.stringify({ Cmd: ["id"] }),
    );

    expect(r.status, r.body).toBe(502);
    expect(message(r)).toContain("ended early");
  });

  it("answers daemon_failed to an exec create reply over 16 MiB", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (!(req.method === "POST" && req.url.endsWith("/exec"))) return API(req, res, raw);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(`{"Id":"${"e".repeat(64)}","pad":"${"x".repeat(16 * 1024 * 1024)}"}`);
    });

    const r = await h.send(
      "POST",
      "/containers/cogmo-task-own/exec",
      JSON.stringify({ Cmd: ["id"] }),
    );

    expect(r.status, r.body).toBe(502);
    expect(message(r)).toContain("exceeds");
  });

  it("keeps each task's exec ids to its own socket", async () => {
    const sibling = await h.proxy.registerTask(SIBLING_SCOPE);
    const theirs = await createExec(SIBLING.name, sibling);
    const before = h.received();

    const r = await h.send("GET", `/exec/${theirs}/json`);

    expect(r.status, r.body).toBe(404);
    expect(h.received()).toEqual(before);
  });

  it("matches an exec id that spans segments as the daemon routes it", async () => {
    const r = await h.send("GET", "/exec/dead/beef/json");

    h.expectRejected(r, 404, []);
    expect(message(r)).toBe("No such exec instance: dead/beef");
  });

  it("answers 404 to an upgrade to an exec the socket did not create", async () => {
    const reply = await h.rawExchange(upgradeRequest("POST", `/exec/${"e".repeat(64)}/start`));

    expect(reply).toMatch(/^HTTP\/1\.1 404 /);
    expect(h.received()).toEqual([]);
  });
});

describe("upgraded streams", () => {
  it.each([
    ["an attach", "POST", "/attach?stream=1", "tcp"],
    ["a websocket attach", "GET", "/attach/ws?stream=1", "websocket"],
  ])(
    "answers 404 to %s on a container the task does not own",
    async (_label, method, suffix, protocol) => {
      const reply = await h.rawExchange(
        upgradeRequestWith(method, `/containers/${SIBLING.name}${suffix}`, protocol),
      );

      expect(reply).toMatch(/^HTTP\/1\.1 404 /);
      expect(h.received()).toEqual([resolveOf(SIBLING.name)]);
    },
  );

  it("forwards a websocket handshake on an owned attach under the full id", async () => {
    const reply = await h.upgradeExchange(
      [
        "GET /containers/cogmo-task-own/attach/ws?stream=1&stdout=1 HTTP/1.1",
        "Host: docker",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"),
    );

    expect(reply).toMatch(/^HTTP\/1\.1 101 /);
    // RFC 6455's example key and its accept value.
    expect(reply).toContain("\r\nUpgrade: websocket\r\n");
    expect(reply).toContain("\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n");
    const handshake = expectDefined(h.daemon.requests().at(-1), "the handshake");
    expect(handshake.url).toBe(`/containers/${OWN.id}/attach/ws?stream=1&stdout=1`);
    expect(handshake.headers).toMatchObject({
      connection: "Upgrade, close",
      upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    });
  });

  it("forwards and answers an upgrade whose client ended its side during the checks", async () => {
    const release = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url === `/containers/cogmo-task-own/json`) {
        release.promise.then(() => API(req, res, raw));
        return;
      }
      API(req, res, raw);
    });
    const client = net.createConnection({ path: h.socket, allowHalfOpen: true });
    client.on("error", () => {});
    let received = "";
    client.on("data", (c: Buffer) => {
      received += c.toString("latin1");
    });
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    client.end(upgradeRequest("POST", "/containers/cogmo-task-own/attach?stream=1"));
    await vi.waitFor(() => expect(h.received()).toEqual([resolveOf("cogmo-task-own")]));

    release.resolve();

    await resolvesWithin(closed, 2_500, "the stream to end");
    expect(received).toMatch(/^HTTP\/1\.1 101 [\s\S]*\r\n\r\nlate-output\n$/);
    expect(h.received()).toEqual([
      resolveOf("cogmo-task-own"),
      `POST /containers/${OWN.id}/attach?stream=1`,
    ]);
  });

  it("answers 500 and logs an upgrade whose checks throw", async () => {
    h.rows.forTask.mockImplementation(() => {
      throw new Error("a bug in the row reader");
    });

    const reply = await h.rawExchange(upgradeRequest("POST", "/containers/cogmo-task-own/attach"));

    expect(reply).toMatch(/^HTTP\/1\.1 500 /);
    expect(h.received()).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK_ID, path: "/containers/cogmo-task-own/attach" }),
      "proxy upgrade failed",
    );
  });

  it.each([
    ["an attach", "POST", "/attach?stream=1&stdout=1", "tcp"],
    ["a websocket attach", "GET", "/attach/ws?stream=1", "websocket"],
  ])(
    "replays %s to an owned container under the full id",
    async (_label, method, suffix, protocol) => {
      const reply = await h.upgradeExchange(
        upgradeRequestWith(method, `/containers/cogmo-task-own${suffix}`, protocol),
      );

      expect(reply).toMatch(/^HTTP\/1\.1 101 /);
      expect(h.received()).toEqual([
        resolveOf("cogmo-task-own"),
        `${method} /containers/${OWN.id}${suffix}`,
      ]);
    },
  );
});

describe("a body the proxy cannot parse", () => {
  it.each([
    ["a container create", "/containers/create"],
    ["an exec create", "/containers/cogmo-task-own/exec"],
    ["a network connect", "/networks/bridge/connect"],
  ])("keeps %s's body out of the answer and the log", async (_label, path) => {
    log.info.mockClear();

    const r = await h.send("POST", path, "s3cr3t-token-value");

    expect(r.status, r.body).toBe(400);
    expect(r.body).not.toContain("s3cr3t");
    expect(JSON.stringify(log.info.mock.calls)).not.toContain("s3cr3t");
  });

  it("names the position of a parse failure", async () => {
    const r = await h.send("POST", "/containers/create", '{"Env":["GITHUB_TOKEN=ghp_s3cr3t"');

    expect(r.status, r.body).toBe(400);
    expect(message(r)).toBe("Cogmo proxy: invalid JSON in request body at position 33");
  });
});
