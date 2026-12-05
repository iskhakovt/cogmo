import { err } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAN_CALLBACK_REGEX } from "../../../agent/coding/plan-keyboard.js";
import { logger } from "../../../logger.js";
import { expectDefined } from "../../../test/assertions.js";
import {
  mockAttachmentStore,
  mockInngest,
  mockTransport,
  mockTransportDeep,
} from "../../../test/factories.js";
import {
  botApiError,
  botLifecycle,
  deliverUpdate,
  mockBotApi,
  resetGrammyMock,
  runUpdate,
} from "../../../test/telegram/grammy-mock.js";
import {
  captureLogLines,
  makeCtx,
  makeDocumentCtx,
  makePhotoCtx,
  makeVoiceCtx,
} from "../../../test/telegram/harness.js";
import type { Transport } from "../../transport.js";
import { setup } from "./index.js";

vi.mock("grammy", async () => (await import("../../../test/telegram/grammy-mock.js")).grammyModule);

type Credentials = Parameters<typeof setup>[0]["credentials"];

function setupWith(credentials: Credentials) {
  return setupOn(mockTransport(), credentials);
}

function setupOn(transport: Transport, credentials: Credentials) {
  return setup({
    channelId: "tg-ch",
    credentials,
    transport,
    attachments: mockAttachmentStore(),
    inngest: mockInngest(),
    boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
  });
}

describe("setup", () => {
  beforeEach(() => {
    resetGrammyMock();
  });

  it("refuses credentials without a bot token, before building a bot", async () => {
    await expect(setupWith({ apiRoot: "https://api.example" })).rejects.toThrow(
      /telegram credentials/,
    );
    expect(mockBotApi.setMyCommands).not.toHaveBeenCalled();
  });

  it("refuses a non-string api root", async () => {
    await expect(setupWith({ token: "fake", apiRoot: 42 })).rejects.toThrow(/telegram credentials/);
  });

  it("starts with a token and an optional api root", async () => {
    await expect(setupWith({ token: "fake" })).resolves.toBeDefined();
    await expect(
      setupWith({ token: "fake", apiRoot: "https://api.example" }),
    ).resolves.toBeDefined();
  });

  it("builds the bot on Telegram's own server when the apiRoot is empty", async () => {
    await setupWith({ token: "fake", apiRoot: "" });

    expect(botLifecycle.options).toEqual({ client: { apiRoot: "https://api.telegram.org" } });
  });

  it("builds the bot on the channel's apiRoot", async () => {
    await setupWith({ token: "fake", apiRoot: "http://bot-api.local:8081" });

    expect(botLifecycle.options).toEqual({ client: { apiRoot: "http://bot-api.local:8081" } });
  });

  // grammY runs middleware in registration order, and a handler that answers
  // an update doesn't call next(). The update-id middleware goes first so it
  // wraps every handler, then the private-chat gate and the sender gate, so no
  // handler runs outside a private chat or for a sender the channel doesn't
  // admit; commands go ahead of the message handlers, so a `/new` never also
  // reaches `message:text`; polling starts last.
  it("registers the bot's middleware in dispatch order", async () => {
    await setupWith({ token: "fake" });

    const order = botLifecycle.registrations;
    expect(order.slice(0, 4)).toEqual(["use", "use", "use", "drop"]);
    expect(order.at(-1)).toBe("start");
    const drop = order.indexOf("drop");
    const text = order.indexOf("on:message:text");
    expect(text).toBeGreaterThan(drop);
    expect(order.lastIndexOf("callbackQuery")).toBeLessThan(text);
  });

  it("counts an update whose handler throws as handled", async () => {
    const handler = vi.fn(async () => {
      throw new Error("handler failed");
    });
    botLifecycle.polling = (stopped) =>
      runUpdate(5, handler)
        .catch(() => {})
        .then(() => stopped);
    const { adapter } = await setupWith({ token: "fake" });

    await adapter.stop();

    expect(handler).toHaveBeenCalledOnce();
    expect(mockBotApi.getUpdates).toHaveBeenCalledWith({ offset: 6, limit: 1, timeout: 0 });
  });

  it("masks the bot token, raw and percent-encoded, in a handler error's line", async () => {
    const token = "123456:AAsecret-tok_en";
    const lines = captureLogLines();
    try {
      await setupWith({ token });
      const onError = expectDefined(botLifecycle.errorHandler, "bot.catch handler");

      onError({
        error: botApiError(
          "sendMessage",
          400,
          `Bad Request: ${token} ${encodeURIComponent(token)} https://bot-api.local/bot${token}/x`,
        ),
        ctx: { update: { update_id: 1 } },
      });

      const line = lines.filter((l) => l.includes("telegram bot error"));
      expect(line).toHaveLength(1);
      expect(line[0]).not.toContain(token);
      expect(line[0]).not.toContain(encodeURIComponent(token));
      expect(line[0]).toContain("Bad Request: <redacted> <redacted>");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("logs a handler's DOMException, token masked, without throwing", async () => {
    const token = "123456:AAsecret-tok_en";
    const lines = captureLogLines();
    try {
      await setupWith({ token });
      const onError = expectDefined(botLifecycle.errorHandler, "bot.catch handler");

      expect(() =>
        onError({
          error: new Error("handler failed", {
            cause: new DOMException(`aborted ${token}`, "TimeoutError"),
          }),
          ctx: { update: { update_id: 1 } },
        }),
      ).not.toThrow();

      const line = lines.filter((l) => l.includes("telegram bot error"));
      expect(line).toHaveLength(1);
      expect(line[0]).not.toContain(token);
      expect(line[0]).toContain("aborted <redacted>");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("counts an update the sender gate drops as handled", async () => {
    const handler = vi.fn(async () => {});
    botLifecycle.polling = (stopped) => runUpdate(5, handler).then(() => stopped);
    const { adapter } = await setupOn(strangerTransport(), { token: "fake" });

    await adapter.stop();

    expect(handler).not.toHaveBeenCalled();
    expect(mockBotApi.getUpdates).toHaveBeenCalledWith({ offset: 6, limit: 1, timeout: 0 });
  });

  it("edits this channel's resolved boundary prompt to its outcome through the bot", async () => {
    // The editor itself is covered in boundary-prompt-editor.test.ts; this
    // pins the glue: the channel's id and the (chatId, messageId, text) order.
    const { editBoundaryPrompt } = await setupWith({ token: "fake" });
    const edit = expectDefined(editBoundaryPrompt, "the boundary prompt editor");

    const result = await edit({
      boundaryId: "b-1",
      channelId: "tg-ch",
      platformAddress: "42",
      promptMessageId: "9001",
      resolvedConversationId: "conv-1",
      reason: "user_fresh",
      drainedInboundCount: 0,
    });

    expect(result).toEqual({ edited: true });
    expect(mockBotApi.editMessageText).toHaveBeenCalledWith("42", 9001, "✦ Started a fresh chat.", {
      reply_markup: { inline_keyboard: [] },
    });
  });
});

describe("polling", () => {
  beforeEach(() => {
    resetGrammyMock();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("hands polling to the adapter, which starts again after getUpdates answers 409", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      let conflicted = false;
      botLifecycle.polling = (stopped) => {
        if (conflicted) return stopped;
        conflicted = true;
        return Promise.reject(
          botApiError("getUpdates", 409, "Conflict: terminated by other getUpdates request"),
        );
      };
      const { adapter } = await setupWith({ token: "fake" });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(botLifecycle.registrations.filter((r) => r === "start")).toHaveLength(2);
      await adapter.stop();
    } finally {
      error.mockRestore();
    }
  });
});

const STRANGER = 999;
const TASK_ID = "00000000-0000-0000-0000-000000000001";

/** Paths of the mock functions under `value` that were called, e.g. `api.getFile`. */
function calledMocks(value: object): string[] {
  return Object.entries(value).flatMap(([key, member]) => {
    if (vi.isMockFunction(member)) return member.mock.calls.length > 0 ? [key] : [];
    if (typeof member !== "object" || member === null) return [];
    return calledMocks(member).map((path) => `${key}.${path}`);
  });
}

/** An update carrying `ctx`, with every way a handler could answer it recorded. */
function update<C extends object>(ctx: C) {
  return {
    update: { update_id: 1 },
    reply: vi.fn().mockResolvedValue({ message_id: 1 }),
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
    editMessageText: vi.fn().mockResolvedValue({}),
    editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
    ...ctx,
  };
}

function tap(data: string, match: ReadonlyArray<string>) {
  return {
    from: { id: STRANGER },
    chat: { id: STRANGER, type: "private" },
    callbackQuery: { data },
    match,
  };
}

/** A transport that admits no one and, past the gate, rejects a stranger as the Transport does. */
function strangerTransport(): Transport {
  const rejected = () => vi.fn().mockResolvedValue(err({ code: "identity_rejected" as const }));
  return mockTransportDeep({
    senders: { admits: vi.fn().mockResolvedValue(false) },
    createConversation: rejected(),
    resumeConversation: rejected(),
    coding: { approvePlan: rejected() },
  });
}

describe("the sender gate", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    resetGrammyMock();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () => new Uint8Array([104, 105]).buffer,
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<[string, string, () => object]>([
    ["a text message", "on:message:text", () => makeCtx(STRANGER, "hello", STRANGER)],
    ["/start", "command:start", () => ({ ...makeCtx(STRANGER, "/start", STRANGER), match: "" })],
    ["/new", "command:new", () => ({ ...makeCtx(STRANGER, "/new", STRANGER), match: "" })],
    ["a photo", "on:message:photo", () => makePhotoCtx(STRANGER, undefined, STRANGER)],
    ["a voice note", "on:message:voice", () => makeVoiceCtx(STRANGER, {}, undefined, STRANGER)],
    [
      "a document",
      "on:message:document",
      () => makeDocumentCtx(STRANGER, { file_name: "notes.txt" }, undefined, STRANGER),
    ],
    ["a /sessions tap", "callbackQuery:^resume:(.+)$", () => tap("resume:work", ["", "work"])],
    [
      "a plan approval tap",
      `callbackQuery:${PLAN_CALLBACK_REGEX.source}`,
      () => tap(`plan:${TASK_ID}:approve`, []),
    ],
  ])("answers %s from a sender the channel doesn't admit with nothing", async (_, key, ctx) => {
    const transport = strangerTransport();
    await setupOn(transport, { token: "fake" });
    const stranger = update(ctx());

    await deliverUpdate(key, stranger);

    expect(calledMocks(stranger)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calledMocks(transport)).toEqual(["senders.admits"]);
    expect(calledMocks(mockBotApi)).toEqual(["setMyCommands"]);
    expect(transport.senders.admits).toHaveBeenCalledWith(String(STRANGER));
  });

  it("passes an admitted sender's message on to its handler", async () => {
    const transport = mockTransport({
      resolveSession: vi.fn().mockResolvedValue({
        id: "session-1",
        channelId: "tg-ch",
        platformAddress: "42",
        conversationId: "conv-1",
        status: "active",
        receive: "routed",
      }),
    });
    await setupOn(transport, { token: "fake" });
    const known = update(makeCtx(111, "hello", 42));

    await deliverUpdate("on:message:text", known);

    expect(transport.senders.admits).toHaveBeenCalledWith("111");
    expect(known.api.sendChatAction).toHaveBeenCalledWith(42, "typing");
    expect(transport.emit).toHaveBeenCalledWith("session-1", "hello", expect.any(Date));
  });

  it("passes an admitted sender's photo on to be downloaded and uploaded", async () => {
    const transport = mockTransport();
    await setupOn(transport, { token: "fake" });

    await deliverUpdate("on:message:photo", update(makePhotoCtx(111)));

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(transport.uploadAttachment).toHaveBeenCalledOnce();
    expect(transport.emit).toHaveBeenCalledOnce();
  });

  it("passes an admitted sender's /start on to its reply", async () => {
    await setupWith({ token: "fake" });
    const start = update({ ...makeCtx(111, "/start", 42), match: "" });

    await deliverUpdate("command:start", start);

    expect(start.reply).toHaveBeenCalledOnce();
  });
});

describe("the private-chat gate", () => {
  beforeEach(() => {
    resetGrammyMock();
  });

  /** An update from the admitted sender 111 in the chat `chat`. */
  function inChat(key: string, chat: { id: number; type: string }) {
    return key.startsWith("callbackQuery:")
      ? update({ ...tap("resume:work", ["", "work"]), from: { id: 111 }, chat })
      : update({ ...makeCtx(111, "hello", chat.id), chat });
  }

  it.each<[string, string]>([
    ["group", "on:message:text"],
    ["supergroup", "on:message:text"],
    ["channel", "on:message:text"],
    ["group", "callbackQuery:^resume:(.+)$"],
    ["supergroup", "callbackQuery:^resume:(.+)$"],
  ])("answers a %s chat's %s with nothing, ahead of the sender gate", async (type, key) => {
    const transport = mockTransport();
    await setupOn(transport, { token: "fake" });
    const ctx = inChat(key, { id: -100, type });

    await deliverUpdate(key, ctx);

    expect(calledMocks(ctx)).toEqual([]);
    expect(calledMocks(transport)).toEqual([]);
    expect(calledMocks(mockBotApi)).toEqual(["setMyCommands"]);
  });

  it("counts an update the private-chat gate drops as handled", async () => {
    const transport = mockTransport();
    const { adapter } = await setupOn(transport, { token: "fake" });

    await deliverUpdate("on:message:text", inChat("on:message:text", { id: -100, type: "group" }));
    await adapter.stop();

    expect(transport.senders.admits).not.toHaveBeenCalled();
    expect(mockBotApi.getUpdates).toHaveBeenCalledWith({ offset: 2, limit: 1, timeout: 0 });
  });

  it("passes a private chat's message on to the sender gate and its handler", async () => {
    const transport = mockTransport({ resolveSession: vi.fn().mockResolvedValue(null) });
    await setupOn(transport, { token: "fake" });

    await deliverUpdate("on:message:text", inChat("on:message:text", { id: 42, type: "private" }));

    expect(transport.senders.admits).toHaveBeenCalledWith("111");
    expect(transport.createConversation).toHaveBeenCalledWith("42", "111", { isPrivate: true });
  });
});
