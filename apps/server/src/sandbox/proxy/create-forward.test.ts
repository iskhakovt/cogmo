import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { createdById, forwardCreate, underCreateDeadline } from "./create-forward.js";
import type { CreateAdmission } from "./in-flight-creates.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("forwardCreate", () => {
  it("leaves no deadline timer behind for a daemon request that throws as it is built", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const req = new http.IncomingMessage(new net.Socket());
    req.method = "POST";
    req.url = "/containers/create";
    req.headers = { host: "docker" };
    const res = mock<http.ServerResponse>();
    res.destroyed = false;
    const plan = {
      // Node refuses a path with a space before any connection is made.
      path: "/containers/create bad",
      body: Buffer.from("{}"),
      created: createdById,
      record: vi.fn(),
      admission: mock<CreateAdmission>(),
    };

    await expect(
      underCreateDeadline(async (deadline) =>
        forwardCreate(
          req,
          res,
          { socketPath: "/nonexistent.sock", signal: new AbortController().signal },
          plan,
          deadline,
        ),
      ),
    ).rejects.toThrow(/unescaped characters/i);
    expect(vi.getTimerCount()).toBe(0);
  });
});
