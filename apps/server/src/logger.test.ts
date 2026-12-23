import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { Bot, HttpError } from "grammy";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLogger, createLogRouter, type LogStream, maskInLogs } from "./logger.js";
import { failedStatement, serverError } from "./test/database-error.js";

/** Shaped like a Bot API token (numeric id, colon, URL-safe base64), but not one. */
const FAKE_SECRET = "AAFake-TokenForTests_0123456789abcdef";
const FAKE_TOKEN = `123456789:${FAKE_SECRET}`;

/** A destination that keeps every line written to it, and every `message` event pino emits on it. */
function capture(): { stream: Writable; lines: string[]; messages: unknown[] } {
  const lines: string[] = [];
  const messages: unknown[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  stream.on("message", (message: unknown) => messages.push(message));
  return { stream, lines, messages };
}

/**
 * The `HttpError` grammY throws when a Bot API request fails on the network: its
 * message names only the method, but it keeps node-fetch's error on
 * `.error`, and that error's message names the URL — token included.
 */
let networkFailure: HttpError;
/** Drops every connection, so the request fails the same way on every run. */
const dropping = createServer();

beforeAll(async () => {
  dropping.on("connection", (socket) => socket.destroy());
  await new Promise<void>((resolve) => dropping.listen(0, "127.0.0.1", resolve));
  const port = (dropping.address() as AddressInfo).port;
  const bot = new Bot(FAKE_TOKEN, { client: { apiRoot: `http://127.0.0.1:${port}` } });
  const failure: unknown = await bot.api.getMe().catch((e: unknown) => e);
  if (!(failure instanceof HttpError)) throw new Error("expected grammY to throw an HttpError");
  networkFailure = failure;
});

afterAll(async () => {
  await new Promise<void>((resolve) => dropping.close(() => resolve()));
});

describe("createLogger", () => {
  it("writes a grammY network failure without the bot token", () => {
    const { stream, lines } = capture();

    createLogger(stream).error({ err: networkFailure }, "telegram polling loop failed");

    const line = lines.join("");
    expect(line).not.toContain(FAKE_SECRET);
    // The nested node-fetch error is still there, with the token segment redacted.
    expect(line).toContain("/bot<redacted>/getMe");
    expect(line).toContain("telegram polling loop failed");
  });

  it("redacts a token wherever it appears in the record, child loggers included", () => {
    const { stream, lines } = capture();

    createLogger(stream)
      .child({ component: "telegram" })
      .warn(
        { url: `https://api.telegram.org/file/bot${FAKE_TOKEN}/photos/file_7.jpg` },
        `download from https://api.telegram.org/file/bot${FAKE_TOKEN}/photos/file_7.jpg failed`,
      );

    const line = lines.join("");
    expect(line).not.toContain(FAKE_SECRET);
    expect(line.match(/\/file\/bot<redacted>\/photos\/file_7\.jpg/g)).toHaveLength(2);
  });

  it("leaves records without a token as pino wrote them", () => {
    const { stream, lines } = capture();

    createLogger(stream).info({ url: "https://api.anthropic.com/v1/messages" }, "plain");

    const record = JSON.parse(lines.join("")) as Record<string, unknown>;
    expect(record).toMatchObject({ url: "https://api.anthropic.com/v1/messages", msg: "plain" });
  });

  it("masks URL credentials and access tokens in a record", () => {
    const { stream, lines } = capture();
    const pat = `ghp_${"a1B2".repeat(9)}`;

    createLogger(stream).warn(
      { err: new Error(`fatal: unable to access 'https://x-access-token:${pat}@github.com/o/r/'`) },
      `push failed\nGH_TOKEN=${pat}`,
    );

    const line = lines.join("");
    expect(line).not.toContain(pat.slice(4));
    expect(line).toContain("https://REDACTED@github.com/o/r/");
    expect(line).toContain(String.raw`push failed\nGH_TOKEN=ghp_REDACTED`);
  });

  it("would otherwise write the token: pino's err serializer reaches node-fetch's message", () => {
    const { stream, lines } = capture();

    pino(stream).error({ err: networkFailure }, "telegram polling loop failed");

    expect(lines.join("")).toContain(FAKE_SECRET);
  });
});

describe("a database error under `err`", () => {
  const CONTENT = "PLANTED-TEXT";

  function written(err: unknown): string {
    const { stream, lines } = capture();
    createLogger(stream).child({ component: "sandbox" }).error({ err }, "write failed");
    return lines.join("");
  }

  it.each([
    ["a failed statement", failedStatement([CONTENT], "23505", "uq_x"), "DrizzleQueryError"],
    ["the driver's own error", serverError(CONTENT, "23505", "uq_x"), "PostgresError"],
    [
      "one nested under another error",
      new Error(`turn failed: ${CONTENT}`, { cause: failedStatement([CONTENT], "23505", "uq_x") }),
      "Error",
    ],
  ])("writes %s as its class, SQLSTATE, constraint and frames", (_case, error, name) => {
    const line = written(error);

    expect(JSON.parse(line)).toMatchObject({
      err: { name, code: "23505", constraint: "uq_x", frames: expect.any(Array) },
      component: "sandbox",
      msg: "write failed",
    });
    expect(line).not.toContain(CONTENT);
  });

  const failed = failedStatement([CONTENT], "40001");
  it.each([
    ["an AggregateError's", new AggregateError([new Error("first"), failed], "all failed")],
    ["one in a field", Object.assign(new Error("wrapped"), { error: failed })],
    ["one a function `cause` returns", new Error("wrapped", { cause: () => failed })],
    [
      "one under five causes",
      [1, 2, 3, 4, 5].reduce<Error>((cause, n) => new Error(`level ${n}`, { cause }), failed),
    ],
    [
      "one in a cycle",
      (() => {
        const outer = new Error("outer", { cause: failed });
        return Object.assign(outer, { self: outer });
      })(),
    ],
    ["one in a plain Error's `errors`", Object.assign(new Error("all"), { errors: [failed] })],
    ["one in an array field", Object.assign(new Error("batch"), { failures: [{ error: failed }] })],
    ["one in a plain object", Object.assign(new Error("batch"), { context: { inner: failed } })],
    ["one behind an array of 200,000", new AggregateError([failed, ...Array(200_000).fill("x")])],
  ])("writes none of the text of %s", (_case, error) => {
    const line = written(error);

    expect(line).not.toContain(CONTENT);
    expect(JSON.parse(line)).toMatchObject({ err: { name: expect.any(String) } });
  });

  /** An error postgres-js rejected a statement with, which it marks with these four fields. */
  function lostConnection(fields: ReadonlyArray<string>): Error {
    const error = Object.assign(new Error(`write CONNECTION_CLOSED ${CONTENT}`), {
      code: "CONNECTION_CLOSED",
    });
    for (const field of fields) {
      Object.defineProperty(error, field, { value: [CONTENT], enumerable: false });
    }
    return error;
  }

  it("writes a lost connection's error by its code", () => {
    const line = written(lostConnection(["query", "parameters", "args", "types"]));

    expect(JSON.parse(line)).toMatchObject({ err: { name: "Error", code: "CONNECTION_CLOSED" } });
    expect(line).not.toContain(CONTENT);
  });

  it("keeps the message of an unrelated error that has a query and parameters", () => {
    expect(JSON.parse(written(lostConnection(["query", "parameters"])))).toMatchObject({
      err: { type: "Error", message: `write CONNECTION_CLOSED ${CONTENT}` },
    });
  });

  it("reduces an error too large to search", () => {
    let made = 0;
    const endless = (): Error =>
      Object.defineProperty(new Error(CONTENT), "cause", {
        get: () => {
          made += 1;
          // Ends the search of an unbounded walk, which would otherwise hang the test.
          if (made > 100_000) throw new Error("searched without a bound");
          return endless();
        },
      });

    const line = written(endless());

    expect(made).toBeLessThan(100_000);
    expect(JSON.parse(line)).toMatchObject({ err: { name: "Error" } });
    expect(line).not.toContain(CONTENT);
  });

  it.each([
    ["the error itself", (log: pino.Logger, error: Error) => log.error(error)],
    ["the error under `err`", (log: pino.Logger, error: Error) => log.error({ err: error })],
  ])("writes no message of its own when given only %s", (_case, write) => {
    const { stream, lines } = capture();
    const log = createLogger(stream).child({ component: "sandbox" });

    write(log, failedStatement([CONTENT], "23505", "uq_x"));

    const line = lines.join("");
    expect(JSON.parse(line)).toMatchObject({
      err: { name: "DrizzleQueryError", code: "23505" },
      msg: "error text withheld",
    });
    expect(line).not.toContain(CONTENT);
  });

  it("leaves the message of a line given only another error, or its own `msg`", () => {
    const { stream, lines } = capture();
    const log = createLogger(stream);

    log.error(new TypeError("bad input"));
    log.error({ err: failedStatement([CONTENT], "23505"), msg: "write failed" });

    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { msg: "bad input" },
      { msg: "write failed" },
    ]);
  });

  it("writes an error it can't read by its kind", () => {
    const hostile = Object.defineProperty(new Error(CONTENT), "cause", {
      get: () => {
        throw new Error("no");
      },
    });

    const line = written(hostile);
    expect(JSON.parse(line)).toMatchObject({ err: { name: "unreadable" } });
    expect(line).not.toContain(CONTENT);
  });

  it("writes any other error as pino does", () => {
    expect(JSON.parse(written(new TypeError("bad input")))).toMatchObject({
      err: { type: "TypeError", message: "bad input", stack: expect.any(String) },
    });
  });
});

describe("maskInLogs", () => {
  /** Shaped like a Bot API token, and registered by no other test in this file. */
  const SECRET = "987654:AAmask-in_logs";

  it("masks a registered secret bare, raw and percent-encoded, in every field and nesting", () => {
    maskInLogs(SECRET);
    const { stream, lines } = capture();

    createLogger(stream).error(
      {
        description: `Unauthorized: ${SECRET}`,
        nested: { echo: encodeURIComponent(SECRET), lower: SECRET.replace(":", "%3a") },
        err: new Error("handler failed", {
          cause: new DOMException(`aborted for ${SECRET}`, "TimeoutError"),
        }),
      },
      `refused ${SECRET}`,
    );

    const [line] = lines;
    expect(line).toBeDefined();
    expect(line).not.toContain("AAmask-in_logs");
    expect(JSON.parse(line ?? "")).toMatchObject({
      description: "Unauthorized: <redacted>",
      nested: { echo: "<redacted>", lower: "<redacted>" },
      err: { message: "handler failed: aborted for <redacted>" },
      msg: "refused <redacted>",
    });
  });

  it("masks a registered secret in a Bot API URL that percent-encodes its dash", () => {
    maskInLogs(SECRET);
    const { stream, lines } = capture();

    createLogger(stream).warn(
      { url: `https://bot-api.local/bot${SECRET.replace("-", "%2D")}/getMe` },
      "request failed",
    );

    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      url: "https://bot-api.local/bot<redacted>/getMe",
    });
  });

  it("masks no secret shorter than 16 characters", () => {
    maskInLogs("1");
    const { stream, lines } = capture();

    createLogger(stream).error({ id: 1 }, "count 1");

    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ id: 1, msg: "count 1" });
  });

  it("leaves a line without the secret as pino wrote it", () => {
    maskInLogs(SECRET);
    const { stream, lines } = capture();

    createLogger(stream).error({ id: "987654" }, "nothing secret");

    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ id: "987654", msg: "nothing secret" });
  });
});

describe("createLogRouter", () => {
  /** A router over two captured streams, and the spy that opens them. */
  function routed() {
    const streams = { stdout: capture(), stderr: capture() };
    const open = vi.fn((name: LogStream) => streams[name].stream);
    const router = createLogRouter(open, "stdout");
    return { router, open, logger: createLogger(router), streams };
  }

  it("opens the selected stream at selection, before any line", () => {
    const { router, open } = routed();

    router.select("stderr");

    expect(open).toHaveBeenCalledExactlyOnceWith("stderr");
  });

  it("throws from the selection when the stream fails to open", () => {
    const failure = new Error("pino-pretty is not installed");
    const router = createLogRouter(() => {
      throw failure;
    }, "stdout");
    createLogger(router);

    expect(() => router.select("stderr")).toThrow(failure);
  });

  it("hands the stream it opens pino's config message", () => {
    const { router, streams } = routed();

    router.select("stderr");

    expect(streams.stderr.messages).toEqual([expect.objectContaining({ code: "PINO_CONFIG" })]);
  });

  it("writes to stdout when no stream is selected", () => {
    const { logger, open, streams } = routed();

    logger.info("first");
    logger.info("second");

    expect(open).toHaveBeenCalledExactlyOnceWith("stdout");
    expect(streams.stdout.lines).toHaveLength(2);
  });

  it("writes every line to the stream selected before the first", () => {
    const { router, logger, open, streams } = routed();

    router.select("stderr");
    logger.info("first");
    logger.warn("second");

    expect(open).toHaveBeenCalledExactlyOnceWith("stderr");
    expect(streams.stderr.lines.join("")).toMatch(/first[\s\S]*second/);
    expect(streams.stdout.lines).toEqual([]);
  });

  it("refuses a selection after the first line, which went to the earlier stream", () => {
    const { router, logger, streams } = routed();

    logger.info("first");

    expect(() => router.select("stderr")).toThrow("log stream already open on stdout");
    logger.info("second");
    expect(streams.stdout.lines).toHaveLength(2);
    expect(streams.stderr.lines).toEqual([]);
  });
});
