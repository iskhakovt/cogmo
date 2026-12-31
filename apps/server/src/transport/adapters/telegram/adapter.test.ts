import { HttpError, Bot as MockBot } from "grammy";
import type { BotFullInfo } from "grammy/types";
import { err, ok } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "../../../logger.js";
import { buildDraftCardKeyboard } from "../../../skills/draft/draft-keyboard.js";
import { buildSkillsApprovalKeyboard } from "../../../skills/skills-keyboard.js";
import { assertKind, expectDefined, resolvesWithin } from "../../../test/assertions.js";
import { mockAttachmentStore, mockTransport } from "../../../test/factories.js";
import {
  deployFactsFixture,
  FIXTURE_DEPLOY_ID,
  FIXTURE_SKILL_ID,
} from "../../../test/skills-fixtures.js";
import {
  botApiError,
  botLifecycle,
  callThroughTransformers,
  mockBotApi,
  resetGrammyMock,
  runUpdate,
} from "../../../test/telegram/grammy-mock.js";
import {
  captureLogLines,
  createAdapter,
  createAdapterWithToken,
} from "../../../test/telegram/harness.js";
import type { Adapter, ChannelLiveness } from "../../types.js";
import { TelegramAdapter } from "./adapter.js";
import { setup } from "./index.js";

vi.mock("grammy", async () => (await import("../../../test/telegram/grammy-mock.js")).grammyModule);

describe("TelegramAdapter", () => {
  beforeEach(() => {
    resetGrammyMock();
  });

  describe("stop", () => {
    it("waits for the update offset to be confirmed", async () => {
      const confirmed = Promise.withResolvers<void>();
      botLifecycle.stop = () => confirmed.promise;
      const { adapter } = await createAdapter();
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(stopped).toBe(false);
      confirmed.resolve();
      await stopping;
      expect(stopped).toBe(true);
    });

    it("logs a failed confirmation instead of throwing", async () => {
      const failure = new Error("network down");
      botLifecycle.stop = () => Promise.reject(failure);
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const { adapter } = await createAdapter();

        await expect(adapter.stop()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith({ err: failure }, expect.any(String));
      } finally {
        warn.mockRestore();
      }
    });

    it("stops polling, then drains the loop", { timeout: 5_000 }, async () => {
      // As in grammY, the polling loop ends only once `stop()` has aborted it.
      const loopEnded = Promise.withResolvers<void>();
      let drained = false;
      botLifecycle.polling = () =>
        loopEnded.promise.then(() => {
          drained = true;
        });
      botLifecycle.stop = async () => {
        setImmediate(() => loopEnded.resolve());
      };
      const { adapter } = await createAdapter();

      await resolvesWithin(adapter.stop(), 2_500, "stop");

      expect(drained).toBe(true);
    });

    it("confirms past the rest of a batch the loop handles after stop()", async () => {
      // grammY's handleUpdates finishes the batch after `stop()`, whose own
      // confirmation stops at the update being handled.
      const handling = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      botLifecycle.polling = async () => {
        for (const updateId of [7, 8, 9]) {
          await runUpdate(updateId, async () => {
            if (updateId !== 7) return;
            handling.resolve();
            await release.promise;
          });
        }
      };
      const { adapter } = await createAdapter();
      await handling.promise;

      const stopping = adapter.stop();
      release.resolve();
      await stopping;

      expect(mockBotApi.getUpdates).toHaveBeenLastCalledWith({ offset: 10, limit: 1, timeout: 0 });
    });

    it("logs a failed confirmation of the handled updates instead of throwing", async () => {
      botLifecycle.polling = (stopped) => runUpdate(7, async () => {}).then(() => stopped);
      const failure = new Error("network down");
      mockBotApi.getUpdates.mockRejectedValueOnce(failure);
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const { adapter } = await createAdapter();

        await expect(adapter.stop()).resolves.toBeUndefined();
        expect(mockBotApi.getUpdates).toHaveBeenCalledWith({ offset: 8, limit: 1, timeout: 0 });
        expect(warn).toHaveBeenCalledWith({ err: failure }, expect.any(String));
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("polling supervision", () => {
    const CONFLICT =
      "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running";
    const conflict = () => botApiError("getUpdates", 409, CONFLICT);
    const HOUR_MS = 60 * 60_000;

    function silenceLogs() {
      return {
        error: vi.spyOn(logger, "error").mockImplementation(() => {}),
        warn: vi.spyOn(logger, "warn").mockImplementation(() => {}),
      };
    }
    let logs: ReturnType<typeof silenceLogs>;

    beforeEach(() => {
      vi.useFakeTimers();
      // Each wait lands at three quarters of its ceiling.
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      logs = silenceLogs();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    /** How many times the adapter has called `bot.start()`. */
    function starts(): number {
      return botLifecycle.registrations.filter((r) => r === "start").length;
    }

    /** Answer each `bot.start()` with the next loop; once they run out, poll until `bot.stop()`. */
    function loops(...queue: Array<(stopped: Promise<void>) => Promise<void>>): void {
      botLifecycle.polling = (stopped) => (queue.shift() ?? ((s) => s))(stopped);
    }

    const rejectWith = (failure: unknown) => () => Promise.reject(failure);

    /** An adapter on the mocked bot that hasn't started polling. */
    function bareAdapter(): TelegramAdapter {
      return new TelegramAdapter(new MockBot("fake"), mockAttachmentStore(), null);
    }

    /** The adapter's projection, which a Telegram adapter always has. */
    function projected(adapter: Pick<Adapter, "liveness">): ChannelLiveness {
      return expectDefined(adapter.liveness(), "liveness");
    }

    const batch = (...ids: number[]) => ({
      ok: true,
      result: ids.map((update_id) => ({ update_id })),
    });
    const refusal = (error_code: number, description: string) => ({
      ok: false,
      error_code,
      description,
    });

    /** One `getUpdates` the loop makes, answered with `reply`. */
    const poll = (reply: unknown) => callThroughTransformers("getUpdates", async () => reply);

    /** One `getUpdates` the loop makes, failing with `failure`, which grammY retries. */
    const failedPoll = (failure: unknown) =>
      callThroughTransformers("getUpdates", () => Promise.reject(failure)).catch(() => {});

    it("waits a backoff that doubles to a cap between consecutive 409s", async () => {
      botLifecycle.polling = () => Promise.reject(conflict());
      const { adapter } = await createAdapter();

      // Three quarters of 5 s doubling to the 5 min cap.
      for (const waitMs of [3_750, 7_500, 15_000, 30_000, 60_000, 120_000, 225_000, 225_000]) {
        const before = starts();
        await vi.advanceTimersByTimeAsync(waitMs - 1);
        expect(starts()).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(starts()).toBe(before + 1);
      }

      expect(logs.error).toHaveBeenLastCalledWith(
        { description: CONFLICT, conflicts: 9, retryInMs: 225_000 },
        expect.stringContaining("409"),
      );
      await adapter.stop();
    });

    it.each([
      [0, 2_500],
      [0.999_999, 5_000],
    ])(
      "restarts after the first 409 at the jittered wait (Math.random() = %s: %s ms)",
      async (random, waitMs) => {
        vi.mocked(Math.random).mockReturnValue(random);
        loops(rejectWith(conflict()));
        const { adapter } = await createAdapter();

        await vi.advanceTimersByTimeAsync(waitMs - 1);
        expect(starts()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(starts()).toBe(2);

        await adapter.stop();
      },
    );

    it.each([
      ["starts the streak over", 10 * 60_000, 3_750],
      ["keeps the streak", 10 * 60_000 - 1, 15_000],
    ])("%s after a run of %i ms, waiting %i ms on its 409", async (_, runMs, waitMs) => {
      const third = Promise.withResolvers<void>();
      loops(rejectWith(conflict()), rejectWith(conflict()), () => third.promise);
      const { adapter } = await createAdapter();
      await vi.advanceTimersByTimeAsync(3_750 + 7_500);
      expect(starts()).toBe(3);

      await vi.advanceTimersByTimeAsync(runMs);
      third.reject(conflict());
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(starts()).toBe(3);
      await vi.advanceTimersByTimeAsync(1);

      expect(starts()).toBe(4);
      await adapter.stop();
    });

    it.each(["getUpdates", "getMe"])(
      "stays down after a 401 from %s, logging the token as revoked or invalid",
      async (method) => {
        loops(rejectWith(botApiError(method, 401, "Unauthorized")));
        const { adapter } = await createAdapter();

        await vi.advanceTimersByTimeAsync(HOUR_MS);

        expect(starts()).toBe(1);
        expect(logs.error).toHaveBeenCalledWith(
          { description: "Unauthorized" },
          expect.stringMatching(/401.*revoked or invalid/),
        );
        await expect(adapter.stop()).resolves.toBeUndefined();
      },
    );

    it.each<[string, unknown]>([
      ["a 404 from a wrong apiRoot", botApiError("deleteWebhook", 404, "Not Found")],
      ["a 400", botApiError("deleteWebhook", 400, "Bad Request: invalid parameter")],
      ["an error that isn't the Bot API's", new Error("onStart threw")],
    ])("stays down after %s, logging it", async (_, failure) => {
      loops(rejectWith(failure));
      const { adapter } = await createAdapter();

      await vi.advanceTimersByTimeAsync(HOUR_MS);

      expect(starts()).toBe(1);
      expect(logs.error).toHaveBeenCalledWith({ err: failure }, expect.any(String));
      await expect(adapter.stop()).resolves.toBeUndefined();
    });

    it("stays down when the loop ends without stop(), logging it", async () => {
      loops(() => Promise.resolve());
      const { adapter } = await createAdapter();

      await vi.advanceTimersByTimeAsync(HOUR_MS);

      expect(starts()).toBe(1);
      expect(logs.error).toHaveBeenCalledWith(expect.stringContaining("without stop()"));
      await expect(adapter.stop()).resolves.toBeUndefined();
    });

    it("clears the backoff on stop(), and starts nothing after it", async () => {
      loops(rejectWith(conflict()));
      const { adapter } = await createAdapter();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.getTimerCount()).toBe(1);

      await adapter.stop();

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      expect(starts()).toBe(1);
    });

    it("leaves polling stopped after a stop() during a restart's setup", async () => {
      // grammY rejects a setup that `bot.stop()` cuts short with "Aborted delay".
      loops(rejectWith(conflict()), (stopped) =>
        stopped.then(() => Promise.reject(new Error("Aborted delay"))),
      );
      const { adapter } = await createAdapter();
      await vi.advanceTimersByTimeAsync(3_750);
      expect(starts()).toBe(2);

      await adapter.stop();
      await vi.advanceTimersByTimeAsync(HOUR_MS);

      expect(starts()).toBe(2);
      expect(logs.error).toHaveBeenCalledOnce();
      expect(logs.warn).not.toHaveBeenCalled();
    });

    it("logs a 409 that settles after stop() as a warning, and starts nothing", async () => {
      const failure = conflict();
      loops((stopped) => stopped.then(() => Promise.reject(failure)));
      const { adapter } = await createAdapter();

      await adapter.stop();
      await vi.advanceTimersByTimeAsync(HOUR_MS);

      expect(starts()).toBe(1);
      expect(logs.warn).toHaveBeenCalledWith({ err: failure }, expect.stringContaining("stopping"));
      expect(logs.error).not.toHaveBeenCalled();
    });

    it("waits at most 1.5 s for the confirmation of the handled updates", async () => {
      loops((stopped) => runUpdate(7, async () => {}).then(() => stopped));
      mockBotApi.getUpdates.mockImplementationOnce(() => new Promise(() => {}));
      const { adapter } = await createAdapter();
      let stopped = false;

      const stopping = adapter.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(1_499);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(stopped).toBe(true);
      expect(mockBotApi.getUpdates).toHaveBeenCalledOnce();
      expect(logs.warn).toHaveBeenCalledWith(
        { deadlineMs: 1_500 },
        expect.stringContaining("timed out"),
      );
      await stopping;
    });

    it("settles a second stop() with the first one's drain", async () => {
      const confirmed = Promise.withResolvers<void>();
      let botStops = 0;
      botLifecycle.stop = () => {
        botStops += 1;
        return confirmed.promise;
      };
      const { adapter } = await createAdapter();
      let secondSettled = false;

      const first = adapter.stop();
      const second = adapter.stop().then(() => {
        secondSettled = true;
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(secondSettled).toBe(false);
      confirmed.resolve();
      await Promise.all([first, second]);
      expect(secondSettled).toBe(true);
      expect(botStops).toBe(1);
    });

    it("refuses startPolling() once polling has started or stopped", async () => {
      const adapter = bareAdapter();
      adapter.startPolling();
      expect(() => adapter.startPolling()).toThrow("while polling");

      await adapter.stop();
      expect(() => adapter.startPolling()).toThrow("while stopped");
    });

    describe("on grammY's own Bot", () => {
      const BOT_INFO: BotFullInfo = {
        id: 1,
        is_bot: true,
        first_name: "cogmo",
        username: "cogmo_bot",
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_guest_queries: false,
        supports_inline_queries: false,
        needs_inline_query_location: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        allows_users_to_create_topics: false,
        has_topic_sidebar: false,
        can_manage_bots: false,
        supports_join_request_queries: false,
      };

      interface ApiCall {
        method: string;
        payload: Record<string, unknown>;
      }

      const isLongPoll = ({ method, payload }: ApiCall) =>
        method === "getUpdates" && typeof payload.timeout === "number" && payload.timeout > 0;

      /** Settles once grammY aborts the request. */
      function openUntilAborted(signal: AbortSignal | null | undefined): Promise<Response> {
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      }

      /**
       * The `call`-th request (1-based) stays open until aborted; later calls
       * to its method `retries`, where `hang` stays open even when aborted.
       */
      interface Hold {
        call: number;
        retries: "succeed" | "fail" | "hang";
      }

      /**
       * A Bot API behind grammY's `fetch`: each long poll takes the next of
       * `polls`, answering once a promise among them settles, and once they
       * run out it stays open until grammY aborts it. Every other call
       * succeeds, except as `hold` says.
       */
      function fakeBotApi(
        polls: Array<object | Promise<object>>,
        hold?: Hold,
      ): { fetch: typeof fetch; calls: ApiCall[] } {
        const calls: ApiCall[] = [];
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const method = String(input).split("/").at(-1) ?? "";
          const payload = z
            .record(z.string(), z.unknown())
            .parse(JSON.parse(String(init?.body ?? "{}")));
          const call = { method, payload };
          calls.push(call);
          if (hold !== undefined && calls.length === hold.call)
            return openUntilAborted(init?.signal);
          const retry =
            hold !== undefined &&
            calls.length > hold.call &&
            calls[hold.call - 1]?.method === method;
          if (retry && hold.retries === "fail") throw new TypeError("fetch failed");
          if (retry && hold.retries === "hang") return new Promise(() => {});
          if (!isLongPoll(call)) {
            return Response.json({ ok: true, result: method === "getUpdates" ? [] : true });
          }
          const next = polls.shift();
          return next === undefined ? openUntilAborted(init?.signal) : Response.json(await next);
        };
        return { fetch, calls };
      }

      async function grammyAdapter(polls: Array<object | Promise<object>>, hold?: Hold) {
        const { Bot: GrammyBot } = await vi.importActual<typeof import("grammy")>("grammy");
        const api = fakeBotApi(polls, hold);
        const bot = new GrammyBot("123:fake", { botInfo: BOT_INFO, client: { fetch: api.fetch } });
        const adapter = new TelegramAdapter(bot, mockAttachmentStore(), null);
        adapter.startPolling();
        return { adapter, calls: api.calls };
      }

      const conflictPoll = { ok: false, error_code: 409, description: CONFLICT };

      it("starts again after a 409 and resumes past the handled update", async () => {
        const info = vi.spyOn(logger, "info").mockImplementation(() => {});
        const { adapter, calls } = await grammyAdapter([
          { ok: true, result: [{ update_id: 41 }] },
          conflictPoll,
        ]);
        await vi.advanceTimersByTimeAsync(0);
        expect(calls.map((c) => c.method)).toEqual(["deleteWebhook", "getUpdates", "getUpdates"]);

        await vi.advanceTimersByTimeAsync(3_750);

        expect(calls.slice(3)).toEqual([
          { method: "deleteWebhook", payload: {} },
          { method: "getUpdates", payload: { offset: 42, timeout: 30, allowed_updates: [] } },
        ]);
        expect(info.mock.calls.filter(([msg]) => msg === "telegram polling started")).toHaveLength(
          2,
        );
        await adapter.stop();
      });

      it("calls nothing but the offset confirmation after a stop() during the backoff", async () => {
        const { adapter, calls } = await grammyAdapter([
          { ok: true, result: [{ update_id: 41 }] },
          conflictPoll,
        ]);
        await vi.advanceTimersByTimeAsync(0);
        const before = calls.length;

        await adapter.stop();
        await vi.advanceTimersByTimeAsync(HOUR_MS);

        expect(calls.slice(before)).toEqual([
          { method: "getUpdates", payload: { offset: 42, limit: 1, timeout: 0 } },
        ]);
      });

      // grammY retries the aborted deleteWebhook at once. Its success resolves
      // the run; its failure ends the retry wait with "Aborted delay".
      it.each(["succeed", "fail"] as const)(
        "ends silently on a stop() during a restart's deleteWebhook whose retries %s, and polls no more",
        async (retries) => {
          const { adapter, calls } = await grammyAdapter(
            [{ ok: true, result: [{ update_id: 41 }] }, conflictPoll],
            { call: 4, retries },
          );
          await vi.advanceTimersByTimeAsync(3_750);
          expect(calls.map((c) => c.method)).toEqual([
            "deleteWebhook",
            "getUpdates",
            "getUpdates",
            "deleteWebhook",
          ]);

          const info = vi.spyOn(logger, "info").mockImplementation(() => {});

          await adapter.stop();
          await vi.advanceTimersByTimeAsync(HOUR_MS);

          const after = calls.slice(4);
          expect(after.map((c) => c.method)).toContain("deleteWebhook");
          expect(after.filter(isLongPoll)).toEqual([]);
          expect(info).not.toHaveBeenCalledWith("telegram polling started");
          expect(logs.error).toHaveBeenCalledOnce();
          expect(logs.warn).not.toHaveBeenCalled();
        },
      );

      /** The offset Telegram last had confirmed: every update below it is gone. */
      const acknowledged = (calls: ApiCall[]) =>
        Math.max(
          ...calls
            .filter((c) => c.method === "getUpdates")
            .map((c) => z.number().parse(c.payload.offset ?? 0)),
        );

      // grammY sleeps out a 429's retry_after with no abort signal.
      it("bounds a stop() during grammY's 429 wait, confirms the handled updates, and polls no more", async () => {
        const { adapter, calls } = await grammyAdapter([
          { ok: true, result: [{ update_id: 41 }] },
          {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 60",
            parameters: { retry_after: 60 },
          },
        ]);
        await vi.advanceTimersByTimeAsync(0);
        const before = calls.length;
        let stopped = false;

        const stopping = adapter.stop().then(() => {
          stopped = true;
        });
        await vi.advanceTimersByTimeAsync(2_999);
        expect(stopped).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(stopped).toBe(true);
        expect(calls.slice(before)).toEqual([
          { method: "getUpdates", payload: { offset: 42, limit: 1, timeout: 0 } },
        ]);
        expect(logs.warn).toHaveBeenCalledWith(
          { boundMs: 3_000 },
          expect.stringContaining("stop bound"),
        );
        await vi.advanceTimersByTimeAsync(HOUR_MS);
        await stopping;
        expect(calls).toHaveLength(before + 1);
        // grammY's acknowledgement, refused before it leaves, warns of nothing.
        expect(logs.warn).toHaveBeenCalledOnce();
        expect(() => adapter.startPolling()).toThrow("while stopped");
        expect(logs.error).not.toHaveBeenCalled();
      });

      it("leaves the update in hand and the rest of its batch for redelivery when a handler outlasts the bound", async () => {
        const handling = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const handled: number[] = [];
        const { Bot: GrammyBot } = await vi.importActual<typeof import("grammy")>("grammy");
        const api = fakeBotApi([
          { ok: true, result: [{ update_id: 41 }, { update_id: 42 }, { update_id: 43 }] },
        ]);
        const bot = new GrammyBot("123:fake", { botInfo: BOT_INFO, client: { fetch: api.fetch } });
        const adapter = new TelegramAdapter(bot, mockAttachmentStore(), null);
        bot.use(async (ctx) => {
          if (ctx.update.update_id === 42) {
            handling.resolve();
            await release.promise;
          }
          handled.push(ctx.update.update_id);
        });
        adapter.startPolling();
        await handling.promise;
        let stopped = false;

        const stopping = adapter.stop().then(() => {
          stopped = true;
        });
        await vi.advanceTimersByTimeAsync(3_000);

        expect(stopped).toBe(true);
        expect(acknowledged(api.calls)).toBe(42);
        const atStop = projected(adapter);
        release.resolve();
        await vi.advanceTimersByTimeAsync(HOUR_MS);
        await stopping;
        expect(handled).toEqual([41, 42]);
        expect(acknowledged(api.calls)).toBe(42);
        expect(projected(adapter)).toMatchObject({
          progressAt: atStop.progressAt,
          handlingSince: null,
        });
        expect(api.calls.filter(isLongPoll)).toHaveLength(1);
      });

      // grammY's immediate retry of the aborted deleteWebhook can't be aborted.
      it("bounds a stop() during a restart's deleteWebhook retry that never settles", async () => {
        const { adapter, calls } = await grammyAdapter(
          [{ ok: true, result: [{ update_id: 41 }] }, conflictPoll],
          { call: 4, retries: "hang" },
        );
        await vi.advanceTimersByTimeAsync(3_750);
        expect(calls.map((c) => c.method)).toEqual([
          "deleteWebhook",
          "getUpdates",
          "getUpdates",
          "deleteWebhook",
        ]);
        let stopped = false;

        const stopping = adapter.stop().then(() => {
          stopped = true;
        });
        await vi.advanceTimersByTimeAsync(2_999);
        expect(stopped).toBe(false);
        expect(calls[4]).toEqual({ method: "deleteWebhook", payload: {} });
        await vi.advanceTimersByTimeAsync(1);

        expect(stopped).toBe(true);
        expect(calls.slice(4).filter((c) => c.method === "getUpdates")).toEqual([
          { method: "getUpdates", payload: { offset: 42, limit: 1, timeout: 0 } },
        ]);
        await vi.advanceTimersByTimeAsync(HOUR_MS);
        await stopping;
        expect(calls.slice(4).filter(isLongPoll)).toEqual([]);
        expect(logs.error).toHaveBeenCalledOnce();
      });

      // grammY hands on an update with no update_id, which must not reach the
      // offset stop() confirms past.
      it("confirms past the valid update alone after a malformed batch", async () => {
        const { adapter, calls } = await grammyAdapter([
          { ok: true, result: [{}] },
          { ok: true, result: [{ update_id: 41 }] },
        ]);
        await vi.advanceTimersByTimeAsync(0);

        await adapter.stop();

        expect(calls.at(-1)).toEqual({
          method: "getUpdates",
          payload: { offset: 42, limit: 1, timeout: 0 },
        });
      });

      it("credits progress for a valid batch, and not for a malformed one", async () => {
        const malformed = Promise.withResolvers<object>();
        const valid = Promise.withResolvers<object>();
        const { adapter } = await grammyAdapter([malformed.promise, valid.promise]);
        const startedAt = performance.now();

        await vi.advanceTimersByTimeAsync(30_000);
        malformed.resolve({ ok: true, result: [{}] });
        await vi.advanceTimersByTimeAsync(0);
        expect(projected(adapter)).toMatchObject({
          state: { kind: "retrying", since: performance.now(), cause: "bad_reply" },
          progressAt: startedAt,
          handlingSince: null,
        });

        await vi.advanceTimersByTimeAsync(30_000);
        valid.resolve({ ok: true, result: [{ update_id: 41 }] });
        await vi.advanceTimersByTimeAsync(0);
        expect(projected(adapter)).toMatchObject({
          state: { kind: "receiving" },
          progressAt: performance.now(),
        });
        await adapter.stop();
      });

      it("hands grammY the replies it polls on unchanged", async () => {
        const handled = vi.fn();
        const { Bot: GrammyBot } = await vi.importActual<typeof import("grammy")>("grammy");
        const api = fakeBotApi([
          { ok: true, result: [{ update_id: 41, message: { text: "hi" } }] },
        ]);
        const bot = new GrammyBot("123:fake", { botInfo: BOT_INFO, client: { fetch: api.fetch } });
        const adapter = new TelegramAdapter(bot, mockAttachmentStore(), null);
        bot.use((ctx) => handled(ctx.update));
        adapter.startPolling();
        await vi.advanceTimersByTimeAsync(0);

        expect(handled).toHaveBeenCalledWith({ update_id: 41, message: { text: "hi" } });
        await adapter.stop();
      });
    });

    describe("liveness", () => {
      const THRESHOLDS = { staleAfterMs: 90_000, wedgedAfterMs: 300_000 };
      const HEALTHY_RUN_MS = 10 * 60_000;

      it("projects an adapter not yet polling as starting, with progress from its construction", async () => {
        const adapter = bareAdapter();
        const builtAt = performance.now();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(projected(adapter)).toEqual({
          state: { kind: "starting" },
          progressAt: builtAt,
          handlingSince: null,
          conflicts: 0,
          thresholds: THRESHOLDS,
        });
      });

      it("starts each run at starting, with progress from the run's start", async () => {
        const adapter = bareAdapter();
        await vi.advanceTimersByTimeAsync(60_000);

        adapter.startPolling();

        expect(projected(adapter)).toMatchObject({
          state: { kind: "starting" },
          progressAt: performance.now(),
        });
        await adapter.stop();
      });

      it("receives on a valid batch, an empty one included, and credits progress", async () => {
        const { adapter } = await createAdapter();

        await vi.advanceTimersByTimeAsync(30_000);
        await poll(batch());
        expect(projected(adapter)).toMatchObject({
          state: { kind: "receiving" },
          progressAt: performance.now(),
        });

        await vi.advanceTimersByTimeAsync(30_000);
        await poll(batch(7, 8));
        expect(projected(adapter)).toMatchObject({
          state: { kind: "receiving" },
          progressAt: performance.now(),
        });
        await adapter.stop();
      });

      it("retries on what grammY retries, from its entry and without progress, until a valid batch", async () => {
        const { adapter } = await createAdapter();
        const startedAt = performance.now();
        await vi.advanceTimersByTimeAsync(1_000);
        const since = performance.now();

        await poll(refusal(502, "Bad Gateway"));
        expect(projected(adapter)).toMatchObject({
          state: {
            kind: "retrying",
            since,
            cause: "server_error",
            error: { code: "502", detail: "Bad Gateway" },
          },
          progressAt: startedAt,
        });

        await vi.advanceTimersByTimeAsync(3_000);
        await poll(refusal(429, "Too Many Requests: retry after 5"));
        await vi.advanceTimersByTimeAsync(5_000);
        await failedPoll(
          new HttpError(
            "Network request for 'getUpdates' failed!",
            Object.assign(new Error("request failed"), {
              name: "FetchError",
              type: "system",
              code: "ECONNRESET",
            }),
          ),
        );
        expect(projected(adapter)).toMatchObject({
          state: {
            kind: "retrying",
            since,
            cause: "network",
            error: { code: "ECONNRESET", detail: null },
          },
          progressAt: startedAt,
        });

        await poll(batch());
        expect(projected(adapter).state).toEqual({ kind: "receiving" });

        await vi.advanceTimersByTimeAsync(1_000);
        await poll({ ok: true });
        expect(projected(adapter).state).toEqual({
          kind: "retrying",
          since: performance.now(),
          cause: "bad_reply",
          error: { code: "unexpected-reply", detail: null },
        });
        await adapter.stop();
      });

      it.each([401, 409])("leaves receive alone on a %i reply, the supervisor's", async (code) => {
        const { adapter } = await createAdapter();
        await poll(batch());

        await poll(refusal(code, "x"));

        expect(projected(adapter).state).toEqual({ kind: "receiving" });
        await adapter.stop();
      });

      it("passes the reply and the failure on unchanged", async () => {
        await createAdapter();
        const reply = batch(1);
        const malformed = { ok: true, result: [{}] };
        const failure = new Error("network down");
        const sent = { ok: true, result: { message_id: 1 } };

        await expect(poll(reply)).resolves.toBe(reply);
        await expect(poll(malformed)).resolves.toBe(malformed);
        await expect(
          callThroughTransformers("getUpdates", () => Promise.reject(failure)),
        ).rejects.toBe(failure);
        await expect(callThroughTransformers("sendMessage", async () => sent)).resolves.toBe(sent);
      });

      it("reads no method but getUpdates", async () => {
        const { adapter } = await createAdapter();

        await callThroughTransformers("sendMessage", async () => refusal(500, "Internal"));

        expect(projected(adapter).state).toEqual({ kind: "starting" });
        await adapter.stop();
      });

      it.each<[string, () => Promise<Pick<Adapter, "liveness">>]>([
        ["idle", async () => bareAdapter()],
        [
          "backoff",
          async () => {
            loops(rejectWith(conflict()));
            const { adapter } = await createAdapter();
            await vi.advanceTimersByTimeAsync(0);
            return adapter;
          },
        ],
        [
          "failed",
          async () => {
            loops(rejectWith(botApiError("getUpdates", 401, "Unauthorized")));
            const { adapter } = await createAdapter();
            await vi.advanceTimersByTimeAsync(0);
            return adapter;
          },
        ],
        [
          "stopped",
          async () => {
            const { adapter } = await createAdapter();
            await adapter.stop();
            return adapter;
          },
        ],
      ])("changes nothing on a getUpdates outcome while %s", async (_, reach) => {
        const adapter = await reach();
        const before = projected(adapter);
        // Inside the backoff, so a credited batch would move progressAt.
        await vi.advanceTimersByTimeAsync(1_000);

        await poll(batch(1));
        await poll(refusal(502, "Bad Gateway"));
        await failedPoll(new Error("network down"));

        expect(projected(adapter)).toEqual(before);
      });

      it("drops an outcome from an earlier run", async () => {
        const firstRun = Promise.withResolvers<void>();
        loops(() => firstRun.promise);
        const { adapter } = await createAdapter();
        const late = Promise.withResolvers<unknown>();
        const inFlight = callThroughTransformers("getUpdates", () => late.promise);
        firstRun.reject(conflict());
        await vi.advanceTimersByTimeAsync(3_750);
        expect(starts()).toBe(2);

        late.resolve(refusal(502, "Bad Gateway"));
        await inFlight;

        expect(projected(adapter).state).toEqual({ kind: "starting" });
        await adapter.stop();
      });

      it("projects a 409's backoff as retrying on a conflict, with progress from the 409", async () => {
        const firstRun = Promise.withResolvers<void>();
        loops(() => firstRun.promise);
        const { adapter } = await createAdapter();
        // A long poll that answers only after 100 s, with a 409.
        await vi.advanceTimersByTimeAsync(100_000);
        const since = performance.now();

        firstRun.reject(conflict());
        await vi.advanceTimersByTimeAsync(0);

        expect(projected(adapter)).toEqual({
          state: {
            kind: "retrying",
            since,
            cause: "conflict",
            error: { code: "409", detail: CONFLICT },
          },
          progressAt: since,
          handlingSince: null,
          conflicts: 1,
          thresholds: THRESHOLDS,
        });
        await adapter.stop();
      });

      it("projects a run's streak until it has run HEALTHY_RUN_MS, then zero", async () => {
        loops(rejectWith(conflict()), rejectWith(conflict()));
        const { adapter } = await createAdapter();
        await vi.advanceTimersByTimeAsync(0);
        expect(projected(adapter).conflicts).toBe(1);
        await vi.advanceTimersByTimeAsync(3_750);
        expect(projected(adapter).conflicts).toBe(2);
        await vi.advanceTimersByTimeAsync(7_500);
        expect(starts()).toBe(3);
        expect(projected(adapter)).toMatchObject({ state: { kind: "starting" }, conflicts: 2 });

        await vi.advanceTimersByTimeAsync(HEALTHY_RUN_MS - 1);
        expect(projected(adapter).conflicts).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(projected(adapter).conflicts).toBe(0);
        await adapter.stop();
      });

      it.each<[string, () => unknown, object]>([
        [
          "a 401",
          () => botApiError("getMe", 401, "Unauthorized"),
          { reason: "unauthorized", error: { code: "401", detail: "Unauthorized" } },
        ],
        [
          "a 404",
          () => botApiError("deleteWebhook", 404, "Not Found"),
          { reason: "rejected", error: { code: "404", detail: "Not Found" } },
        ],
        [
          "an error that isn't the Bot API's",
          () => new Error("onStart threw"),
          { reason: "rejected", error: { code: "unknown", detail: null } },
        ],
      ])(
        "projects the failure after %s, with progress from before it",
        async (_, failure, failed) => {
          const run = Promise.withResolvers<void>();
          loops(() => run.promise);
          const { adapter } = await createAdapter();
          const builtAt = performance.now();
          await vi.advanceTimersByTimeAsync(60_000);

          run.reject(failure());
          await vi.advanceTimersByTimeAsync(0);

          expect(projected(adapter)).toEqual({
            state: { kind: "failed", ...failed },
            progressAt: builtAt,
            handlingSince: null,
            conflicts: 0,
            thresholds: THRESHOLDS,
          });
        },
      );

      it("projects a loop that ends without stop() as failed, with no error", async () => {
        loops(() => Promise.resolve());
        const { adapter } = await createAdapter();
        await vi.advanceTimersByTimeAsync(0);

        expect(projected(adapter).state).toEqual({ kind: "failed", reason: "ended", error: null });
      });

      it("projects stopped", async () => {
        const { adapter } = await createAdapter();

        await adapter.stop();

        expect(projected(adapter).state).toEqual({ kind: "stopped" });
      });

      it("marks the update in hand, and credits progress once it finishes", async () => {
        const release = Promise.withResolvers<void>();
        loops((stopped) => runUpdate(7, () => release.promise).then(() => stopped));
        const { adapter } = await createAdapter();
        const handlingSince = performance.now();

        await vi.advanceTimersByTimeAsync(400_000);
        expect(projected(adapter)).toMatchObject({ handlingSince, progressAt: handlingSince });

        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(projected(adapter)).toMatchObject({
          handlingSince: null,
          progressAt: performance.now(),
        });
        await adapter.stop();
      });

      it("credits no progress for an update with no id", async () => {
        const release = Promise.withResolvers<void>();
        loops((stopped) => runUpdate(undefined, () => release.promise).then(() => stopped));
        const { adapter } = await createAdapter();
        const startedAt = performance.now();
        await vi.advanceTimersByTimeAsync(60_000);

        release.resolve();
        await vi.advanceTimersByTimeAsync(0);

        expect(projected(adapter)).toMatchObject({ handlingSince: null, progressAt: startedAt });
        await adapter.stop();
        expect(mockBotApi.getUpdates).not.toHaveBeenCalled();
      });
    });

    describe("the token in log lines", () => {
      /** Shaped like a Bot API token (numeric id, colon, URL-safe base64), but not one. */
      const TOKEN = "123456:AAsecret-tok_en";
      const ENCODED = encodeURIComponent(TOKEN);
      /** The token every way a Bot API error can echo it: bare, percent-encoded, and in a URL. */
      const ECHO = `${TOKEN} ${ENCODED} https://bot-api.local/bot${TOKEN}/getUpdates https%3A%2F%2Fbot-api.local%2Fbot${ENCODED}`;
      let lines: string[];

      beforeEach(() => {
        lines = captureLogLines();
      });

      /** The lines written whose message contains `msg`, which must be there. */
      function written(msg: string): string {
        const matching = lines.filter((line) => line.includes(msg));
        expect(matching).not.toEqual([]);
        return matching.join("");
      }

      /** Assert `line` keeps the field that carried the token, with the token masked. */
      function expectMasked(line: string): void {
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain(ENCODED);
        expect(line).toContain("<redacted>");
      }

      const echoing = (method: string, code: number) =>
        botApiError(method, code, `Refused: ${ECHO}`);

      /** A failed request, as grammY wraps node-fetch's error. */
      const failedRequest = () =>
        new HttpError(
          "Network request for 'getUpdates' failed!",
          Object.assign(new Error(`request to ${ECHO} failed`), {
            name: "FetchError",
            type: "system",
            code: "ECONNRESET",
          }),
        );

      it("masks the token in the 409 line", async () => {
        loops(rejectWith(echoing("getUpdates", 409)));
        const { adapter } = await createAdapterWithToken(TOKEN);
        await vi.advanceTimersByTimeAsync(0);

        expectMasked(written("conflict (409)"));
        await adapter.stop();
      });

      it("masks the token in the 401 line", async () => {
        loops(rejectWith(echoing("getMe", 401)));
        await createAdapterWithToken(TOKEN);
        await vi.advanceTimersByTimeAsync(0);

        expectMasked(written("(401)"));
      });

      it.each<[string, () => unknown]>([
        ["a Bot API refusal", () => echoing("deleteWebhook", 404)],
        ["a failed request", failedRequest],
        ["an error with a cause", () => new Error(ECHO, { cause: new Error(ECHO) })],
      ])("masks the token in the failure line after %s", async (_, failure) => {
        loops(rejectWith(failure()));
        const { adapter } = await createAdapterWithToken(TOKEN);
        await vi.advanceTimersByTimeAsync(0);

        expectMasked(written("failed; down until cogmo restarts"));
        const { state } = projected(adapter);
        assertKind(state, "failed");
        expect(state.error?.code).not.toContain(TOKEN);
      });

      it("masks the token in a failure that settles while stopping", async () => {
        loops((stopped) => stopped.then(() => Promise.reject(echoing("getUpdates", 409))));
        const { adapter } = await createAdapterWithToken(TOKEN);

        await adapter.stop();

        expectMasked(written("failed while stopping"));
      });

      it("masks the token in both stop warnings", async () => {
        botLifecycle.stop = () => Promise.reject(echoing("getUpdates", 409));
        loops((stopped) => runUpdate(7, async () => {}).then(() => stopped));
        mockBotApi.getUpdates.mockRejectedValueOnce(failedRequest());
        const { adapter } = await createAdapterWithToken(TOKEN);

        await adapter.stop();

        expectMasked(written("stopping grammY's polling failed"));
        expectMasked(written("confirming the handled updates on stop failed"));
      });
    });
  });

  it("deliver sends via bot API", async () => {
    const { adapter } = await createAdapter();
    await adapter.deliver("12345", "response");

    expect(mockBotApi.sendMessage).toHaveBeenCalledWith(12345, "response");
  });

  it("deliver sends a media-only reply's photo with no empty text message before it", async () => {
    const { adapter } = await createAdapter();
    await adapter.deliver("12345", {
      text: "",
      images: [{ data: Buffer.from("png"), mediaType: "image/png", path: "generated/a.png" }],
    });

    expect(mockBotApi.sendMessage).not.toHaveBeenCalled();
    expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(1);
  });

  describe("streaming", () => {
    async function createStreamingAdapter() {
      const { adapter } = await createAdapter();
      return adapter as unknown as TelegramAdapter;
    }

    it("openStream sends initial message on first push", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Hello" });

      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "Hello");
    });

    it("reuses the open handle when the same runId opens the stream again", async () => {
      // A turn's activities open its stream under one key. The #activeStreams
      // map must hand back the SAME handle, so their pushes land in the one
      // live Telegram message instead of opening a second bubble.
      const adapter = await createStreamingAdapter();
      const first = await adapter.openStream("42", "run-1");
      await first.push({ type: "text_delta", text: "Hello" });

      const second = await adapter.openStream("42", "run-1");
      expect(second).toBe(first);

      // Pushes through the re-opened reference keep editing the original
      // message — exactly one sendMessage across both references.
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
      await second.push({ type: "text_delta", text: " again" });
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(42, 100, "Hello again");
    });

    it("opens a fresh handle for the same runId only after finish", async () => {
      // finish() removes the runId from #activeStreams — a later open for
      // the same id (a replay invocation after the stream closed) starts a
      // new handle. Its buffer is empty, so unless something actually
      // pushes, no new Telegram message is created.
      const adapter = await createStreamingAdapter();
      const first = await adapter.openStream("42", "run-1");
      await first.push({ type: "text_delta", text: "done" });
      await first.finish();

      const second = await adapter.openStream("42", "run-1");
      expect(second).not.toBe(first);
      mockBotApi.sendMessage.mockClear();
      await second.finish();
      expect(mockBotApi.sendMessage).not.toHaveBeenCalled();
    });

    it("subsequent pushes edit the message", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Hello" });
      // Advance time past throttle interval
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
      await handle.push({ type: "text_delta", text: " world" });

      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(42, 100, "Hello world");
    });

    it("finish sends final edit", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "done" });
      mockBotApi.editMessageText.mockClear();
      await handle.finish();

      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(42, 100, "done", {
        parse_mode: "HTML",
      });
    });

    it("finish falls back to plain text when HTML parse fails", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "done" });
      mockBotApi.editMessageText
        .mockReset()
        .mockRejectedValueOnce(new Error("can't parse entities"))
        .mockResolvedValue(true);

      await handle.finish();

      // First call is the HTML attempt; the retry writes the plain body rather
      // than trusting whatever the throttled edits left on the message.
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(2);
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 100, "done");
    });

    it("finish swallows not-modified on the plain-text retry", async () => {
      // The common case: the throttled edits already wrote this exact plain
      // body, so Telegram rejects the retry as redundant. That's the no-op the
      // retry wants — it must not surface as a failed turn.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "done" });
      mockBotApi.editMessageText
        .mockReset()
        .mockRejectedValueOnce(new Error("can't parse entities"))
        .mockRejectedValueOnce(new Error("message is not modified"))
        .mockResolvedValue(true);

      await expect(handle.finish()).resolves.toEqual(ok(undefined));
    });

    it("abort appends error to message", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "partial" });
      mockBotApi.editMessageText.mockClear();
      await handle.abort("LLM failed");

      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(42, 100, "partial\n\n⚠️ LLM failed");
    });

    it("retract drops the streamed fragment so the next text owns the message alone", async () => {
      // The degraded off-ramp's shape: text streamed and was edited into the
      // live message, then the turn was cut off and the orchestrator retracts
      // before pushing its reply. Without the retraction the reply is appended
      // to the fragment and the user reads a mid-word splice of the two.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "The three key points are: (1) the dep" });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        "The three key points are: (1) the dep",
      );
      mockBotApi.editMessageText.mockClear();

      await handle.push({
        type: "retract",
        text: "The three key points are: (1) the dep",
        toolUseIds: [],
      });
      await handle.push({ type: "text_delta", text: "This conversation is too long." });
      await handle.finish();

      // Every write after the retraction carries the reply and nothing else,
      // and it edits the message the fragment was in rather than trailing it.
      const bodies = mockBotApi.editMessageText.mock.calls.map((call) => String(call[2]));
      expect(bodies.length).toBeGreaterThan(0);
      for (const body of bodies) {
        expect(body).toContain("This conversation is too long.");
        expect(body).not.toContain("three key points");
      }
      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(42, 100, expect.anything(), {
        parse_mode: "HTML",
      });
      // No second message: the fragment was replaced, not followed.
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("retract keeps the earlier iteration's text and cuts only the named tail", async () => {
      // A multi-iteration turn: the first iteration narrated and ran a tool, so
      // it is in the turn's persisted messages; the second streamed a fragment
      // and then degraded. The retraction names that fragment alone, and the
      // banner appended after it belongs to the same dropped iteration — so
      // both go, and the narration the transcript holds stays on the message.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Let me check the weather.\n" });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
      await handle.push({ type: "tool_start", id: "t1", name: "get_weather", input: {} });
      await handle.push({ type: "text_delta", text: "18C in Paris and rising, so" });
      await handle.push({ type: "tool_start", id: "t2", name: "get_weather", input: {} });
      mockBotApi.editMessageText.mockClear();

      await handle.push({
        type: "retract",
        text: "18C in Paris and rising, so",
        toolUseIds: ["t2"],
      });
      await handle.push({ type: "text_delta", text: "I ran out of room, ask me again." });
      await handle.finish();

      const bodies = mockBotApi.editMessageText.mock.calls.map((call) => String(call[2]));
      const final = expectDefined(bodies.at(-1), "final message body");
      expect(final).toContain("Let me check the weather.");
      expect(final).toContain("get_weather");
      expect(final).toContain("I ran out of room, ask me again.");
      expect(final).not.toContain("18C in Paris");
      // The retraction edits the message the turn was already writing into.
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("retracts an iteration whose text straddles its own tool banner", async () => {
      // The dropped iteration streamed prose, ran a tool, then streamed more.
      // Its text is therefore not contiguous in the live message — the banner
      // sits between the two halves — so the retraction has to be located by
      // stream structure. Searching the rendered message for the named text
      // finds nothing here, and treating "not found" as "already flushed"
      // takes the earlier iteration's narration down with it.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Let me check the weather.\n" });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
      await handle.push({ type: "tool_start", id: "t1", name: "get_weather", input: {} });
      await handle.push({ type: "text_delta", text: "Paris is " });
      await handle.push({ type: "tool_start", id: "t2", name: "get_forecast", input: {} });
      await handle.push({ type: "text_delta", text: "18C right now" });
      mockBotApi.editMessageText.mockClear();

      await handle.push({
        type: "retract",
        text: "Paris is 18C right now",
        toolUseIds: ["t2"],
      });
      await handle.push({ type: "text_delta", text: "I ran out of room, ask me again." });
      await handle.finish();

      const final = expectDefined(
        mockBotApi.editMessageText.mock.calls.map((call) => String(call[2])).at(-1),
        "final message body",
      );
      expect(final).toContain("Let me check the weather.");
      expect(final).toContain("get_weather");
      expect(final).toContain("I ran out of room, ask me again.");
      expect(final).not.toContain("Paris is");
      expect(final).not.toContain("18C right now");
      expect(final).not.toContain("get_forecast");
    });

    it("retracts a dropped iteration that streamed only a tool call", async () => {
      // `text` is empty and `toolUseIds` is not: the degrade landed before the
      // iteration produced prose. The banner belongs to a call that is not
      // persisted — and on a context overflow never ran at all — so it goes,
      // while the earlier iteration's banner and narration stay.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Checking the weather.\n" });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
      await handle.push({ type: "tool_start", id: "t1", name: "get_weather", input: {} });
      await handle.push({ type: "tool_start", id: "t2", name: "get_forecast", input: {} });
      mockBotApi.editMessageText.mockClear();

      await handle.push({ type: "retract", text: "", toolUseIds: ["t2"] });
      await handle.push({ type: "text_delta", text: "I ran out of room, ask me again." });
      await handle.finish();

      const final = expectDefined(
        mockBotApi.editMessageText.mock.calls.map((call) => String(call[2])).at(-1),
        "final message body",
      );
      expect(final).toContain("Checking the weather.");
      expect(final).toContain("get_weather");
      expect(final).toContain("I ran out of room, ask me again.");
      expect(final).not.toContain("get_forecast");
    });

    it("retracts the named text in append-only mode, where no banners exist", async () => {
      // Append-only mode never appends banners, so the buffer is text alone and
      // `toolUseIds` names nothing present. The text cut must still land in the
      // right place.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1", {
        chunkChars: 4000,
        allowEdits: false,
      });

      await handle.push({ type: "text_delta", text: "Let me check the weather.\n" });
      await handle.push({ type: "tool_start", id: "t1", name: "get_weather", input: {} });
      await handle.push({ type: "text_delta", text: "Paris is 18C" });

      await handle.push({ type: "retract", text: "Paris is 18C", toolUseIds: ["t1"] });
      await handle.push({ type: "text_delta", text: "I ran out of room." });
      await handle.finish();

      const sent = mockBotApi.sendMessage.mock.calls.map((call) => String(call[1])).join("\n");
      expect(sent).toContain("Let me check the weather.");
      expect(sent).toContain("I ran out of room.");
      expect(sent).not.toContain("Paris is 18C");
    });

    it("delivers the reply as plain text when its HTML render fails after a retraction", async () => {
      // A retraction cuts the body the throttled edits wrote out of the chunk,
      // so on a parse failure the message shows retracted text and the reply
      // has never been written. The plain-text retry has to write it.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "The three key points are: (1) the dep" });
      await handle.push({
        type: "retract",
        text: "The three key points are: (1) the dep",
        toolUseIds: [],
      });
      await handle.push({ type: "text_delta", text: "I hit a **wall** there, try again." });

      mockBotApi.editMessageText
        .mockReset()
        .mockRejectedValueOnce(new Error("can't parse entities"))
        .mockResolvedValue(true);
      await handle.finish();

      const bodies = mockBotApi.editMessageText.mock.calls.map((call) => String(call[2]));
      // First the HTML render, then the source markdown as plain text — the
      // user ends up with the reply either way, never the retracted fragment.
      expect(bodies[0]).toContain("<b>wall</b>");
      expect(bodies.at(-1)).toBe("I hit a **wall** there, try again.");
    });

    it("retry dedup returns same handle for same runId", async () => {
      const adapter = await createStreamingAdapter();
      const handle1 = await adapter.openStream("42", "run-1");
      const handle2 = await adapter.openStream("42", "run-1");

      expect(handle1).toBe(handle2);
    });

    it("different runId creates different handle", async () => {
      const adapter = await createStreamingAdapter();
      const handle1 = await adapter.openStream("42", "run-1");
      const handle2 = await adapter.openStream("42", "run-2");

      expect(handle1).not.toBe(handle2);
    });

    it("tool_start appends tool indicator", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Let me search." });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
      await handle.push({
        type: "tool_start",
        id: "t1",
        name: "web_search",
        input: {},
      });

      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(
        42,
        100,
        "Let me search.\n🔍 web_search...\n",
      );
    });

    describe("4096-char overflow", () => {
      // Reproduces the prod MESSAGE_TOO_LONG class of failure: cumulative
      // streaming edits crossed Telegram's per-message char cap, every edit
      // after that point 400'd, and the conversation was marked errored.
      // The fix rotates to a fresh message before the cap; the assertions
      // here guard that every call to send/edit fits inside the cap.

      const TELEGRAM_CAP = 4096;

      it("a single push larger than the cap splits into multiple messages", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1");

        mockBotApi.sendMessage.mockClear();
        mockBotApi.editMessageText.mockClear();
        // Each paragraph is ~1100 chars; eight of them = ~8800 chars (>2x cap).
        // Paragraph boundaries are natural split points the boundary finder
        // should prefer.
        const para = `${"x".repeat(1100)}`;
        const big = Array(8).fill(para).join("\n\n");
        await handle.push({ type: "text_delta", text: big });
        await handle.finish();

        const sendCalls = mockBotApi.sendMessage.mock.calls;
        const editCalls = mockBotApi.editMessageText.mock.calls;
        // Multiple physical messages, not one 8800-char edit.
        expect(sendCalls.length + editCalls.length).toBeGreaterThan(1);
        for (const [, body] of sendCalls) {
          expect(typeof body).toBe("string");
          expect((body as string).length).toBeLessThanOrEqual(TELEGRAM_CAP);
        }
        for (const [, , body] of editCalls) {
          expect(typeof body).toBe("string");
          expect((body as string).length).toBeLessThanOrEqual(TELEGRAM_CAP);
        }
      });

      it("cumulative pushes that cross the cap rotate to a new message", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1");

        mockBotApi.sendMessage.mockClear();
        // Two messages so the test can observe the rotation: send first, then
        // a fresh sendMessage after the cap is crossed (with a different id).
        mockBotApi.sendMessage
          .mockResolvedValueOnce({ message_id: 100 })
          .mockResolvedValue({ message_id: 200 });
        mockBotApi.editMessageText.mockClear();

        // 4 chunks × 1100 chars = 4400 chars total, crosses the 4000-char
        // chunk target after the third push. Pre-compute the base time so
        // each iteration sets an absolute, predictable Date.now value
        // (re-reading Date.now inside the loop would compound with the spy
        // installed on the previous iteration).
        const chunk = "x".repeat(1100);
        const t0 = Date.now();
        for (let i = 0; i < 4; i++) {
          vi.spyOn(Date, "now").mockReturnValue(t0 + (i + 1) * 1000);
          await handle.push({ type: "text_delta", text: chunk });
        }
        await handle.finish();

        // At least one sendMessage after the original (a rotation happened),
        // and every payload fits the cap.
        expect(mockBotApi.sendMessage.mock.calls.length).toBeGreaterThanOrEqual(2);
        for (const [, body] of mockBotApi.sendMessage.mock.calls) {
          expect((body as string).length).toBeLessThanOrEqual(TELEGRAM_CAP);
        }
        for (const [, , body] of mockBotApi.editMessageText.mock.calls) {
          expect((body as string).length).toBeLessThanOrEqual(TELEGRAM_CAP);
        }
      });

      it("a long code block split mid-fence renders every chunk inside <pre>", async () => {
        // The bug without rebalancing: head ends inside an open fence; tail
        // starts with raw body text (no opening fence). marked auto-closes
        // the head's fence at EOF (so head looks fine), but the tail renders
        // the continuation as paragraph text — code shows as plain prose
        // with no monospace formatting, and the trailing ``` becomes literal
        // backticks. Rebalancing restores the fence on the tail.
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1");

        mockBotApi.sendMessage.mockClear();
        mockBotApi.editMessageText.mockClear();
        mockBotApi.sendMessage
          .mockResolvedValueOnce({ message_id: 100 })
          .mockResolvedValue({ message_id: 200 });

        // Distinctive body content lets us locate the code in the rendered
        // output. 5000+ chars guarantees at least one mid-fence split.
        const body = "marker_token\n".repeat(400);
        await handle.push({
          type: "text_delta",
          text: `Output:\n\n\`\`\`python\n${body}\`\`\``,
        });
        await handle.finish();

        // Only HTML-rendered calls represent the finalized state of a chunk.
        // Plain-text edits during streaming carry no `parse_mode` and don't
        // assert anything about formatting — they get replaced by an HTML
        // render at finalize.
        const isHtml = (opts: unknown): boolean =>
          typeof opts === "object" &&
          opts !== null &&
          (opts as { parse_mode?: string }).parse_mode === "HTML";
        const renderedBodies = [
          ...mockBotApi.sendMessage.mock.calls
            .filter((c) => isHtml(c[2]))
            .map((c) => c[1] as string),
          ...mockBotApi.editMessageText.mock.calls
            .filter((c) => isHtml(c[3]))
            .map((c) => c[2] as string),
        ];
        // More than one rendered chunk (we split mid-fence) — proves the
        // rotation actually happened, not just a single oversized message.
        expect(renderedBodies.length).toBeGreaterThan(1);

        for (const b of renderedBodies) {
          if (b.includes("marker_token")) {
            // Body must be inside a <pre> block, not a <p> (which is what
            // marked emits when the continuation lacks an opening fence).
            const preBlock = b.match(/<pre[\s\S]*?<\/pre>/);
            expect(preBlock).not.toBeNull();
            expect(preBlock?.[0]).toContain("marker_token");
          }
          // No literal triple-backticks left over from an unclosed fence.
          expect(b).not.toMatch(/```/);
        }
      });
    });

    describe("append-only mode (allowEdits=false)", () => {
      it("never edits a message mid-stream — sub-chunk pushes accumulate silently", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1", {
          chunkChars: 4000,
          allowEdits: false,
        });

        await handle.push({ type: "text_delta", text: "hello" });
        await handle.push({ type: "text_delta", text: " world" });

        // No send and no edit until either chunk boundary or finish.
        expect(mockBotApi.sendMessage).not.toHaveBeenCalled();
        expect(mockBotApi.editMessageText).not.toHaveBeenCalled();

        await handle.finish();
        expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "hello world", {
          parse_mode: "HTML",
        });
        expect(mockBotApi.editMessageText).not.toHaveBeenCalled();
      });

      it("drops tool_start and status banners (no in-message hint to leak)", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1", {
          chunkChars: 4000,
          allowEdits: false,
        });

        await handle.push({ type: "text_delta", text: "thinking" });
        await handle.push({
          type: "tool_start",
          id: "t1",
          name: "web_search",
          input: {},
        });
        await handle.push({ type: "status", message: "still here" });
        await handle.push({ type: "text_delta", text: " done" });
        await handle.finish();

        // The banner text must not have made it into the final send body.
        expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "thinking done", {
          parse_mode: "HTML",
        });
      });

      it("kicks the typing heartbeat on first push and clears it on finish", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          const adapter = await createStreamingAdapter();
          const handle = await adapter.openStream("42", "run-1", {
            chunkChars: 4000,
            allowEdits: false,
          });

          await handle.push({ type: "text_delta", text: "x" });
          // Immediate kick on first push.
          expect(mockBotApi.sendChatAction).toHaveBeenCalledWith(42, "typing");
          const initial = mockBotApi.sendChatAction.mock.calls.length;

          // Advance past one refresh interval (3500ms).
          await vi.advanceTimersByTimeAsync(4000);
          expect(mockBotApi.sendChatAction.mock.calls.length).toBeGreaterThan(initial);

          const beforeFinish = mockBotApi.sendChatAction.mock.calls.length;
          await handle.finish();
          // Another interval after finish — no more typing kicks once cleared.
          await vi.advanceTimersByTimeAsync(8000);
          expect(mockBotApi.sendChatAction.mock.calls.length).toBe(beforeFinish);
        } finally {
          vi.useRealTimers();
        }
      });

      it("rotates messages at the per-profile chunk target, not the default 4000", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1", {
          chunkChars: 150,
          allowEdits: false,
        });

        // Two paragraphs, each ~120 chars — together they exceed the 150-char
        // target so the first must rotate before the second lands.
        const para = "a".repeat(120);
        await handle.push({ type: "text_delta", text: `${para}\n\n${para}` });
        await handle.finish();

        // First chunk shipped on overflow, second on finish — two sends, no edits.
        expect(mockBotApi.sendMessage.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(mockBotApi.editMessageText).not.toHaveBeenCalled();
      });
    });
  });

  describe("stream write failures", () => {
    beforeEach(() => {
      mockBotApi.sendMessage.mockReset().mockResolvedValue({ message_id: 100 });
      mockBotApi.editMessageText.mockReset().mockResolvedValue({});
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function createStreamingAdapter(): Promise<TelegramAdapter> {
      const { adapter } = await createAdapter();
      return adapter as unknown as TelegramAdapter;
    }

    /** Telegram's flood-wait answer, shaped as grammY's `GrammyError` carries it. */
    function tooManyRequests(retryAfterSeconds: number): Error {
      return Object.assign(
        new Error(
          `Call to 'editMessageText' failed! (429: Too Many Requests: retry after ${retryAfterSeconds})`,
        ),
        { error_code: 429, parameters: { retry_after: retryAfterSeconds } },
      );
    }

    const text = (t: string) => ({ type: "text_delta", text: t }) as const;

    it("waits out a 429 on a streaming edit, then writes the latest text", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      expect(await handle.push(text("Hello"))).toEqual(ok(undefined));

      mockBotApi.editMessageText.mockRejectedValueOnce(tooManyRequests(3));
      await vi.advanceTimersByTimeAsync(600);
      expect(await handle.push(text(" world"))).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);

      // Inside the wait nothing is written, however long past the edit interval.
      await vi.advanceTimersByTimeAsync(1000);
      expect(await handle.push(text("!"))).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);

      // Once retry_after has passed, the live message catches up unprompted.
      await vi.advanceTimersByTimeAsync(2000);
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(2);
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 100, "Hello world!");

      expect(await handle.finish()).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 100, "Hello world!", {
        parse_mode: "HTML",
      });
    });

    it("retries a rate-limited final write once retry_after has passed", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValueOnce(tooManyRequests(2));

      const finishing = handle.finish();
      await vi.advanceTimersByTimeAsync(1999);
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(await finishing).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(2);
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 100, "done", {
        parse_mode: "HTML",
      });
    });

    it("fails the handle when retry_after exceeds the wait it will take", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValueOnce(tooManyRequests(3600));

      expect(await handle.finish()).toEqual(err(expect.stringContaining("retry after 3600")));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);
    });

    it("fails the handle when Telegram keeps rate-limiting a write", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValue(tooManyRequests(1));

      const finishing = handle.finish();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(await finishing).toEqual(err(expect.stringContaining("429")));
      const attempts = mockBotApi.editMessageText.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(attempts);
    });

    /** A Bot API 5xx, shaped as grammY's `GrammyError` carries it. */
    function serverError(code: number): Error {
      return Object.assign(
        new Error(`Call to 'editMessageText' failed! (${code}: Internal Server Error)`),
        { error_code: code, parameters: {} },
      );
    }

    /** A failed request, shaped as grammY's `HttpError`. */
    function networkError(): Error {
      return Object.assign(new Error("Network request for 'editMessageText' failed!"), {
        name: "HttpError",
      });
    }

    it("retries a final write after a 5xx, then lands it", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValueOnce(serverError(502));

      const finishing = handle.finish();
      await vi.advanceTimersByTimeAsync(999);
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(await finishing).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(2);
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 100, "done", {
        parse_mode: "HTML",
      });
    });

    it("fails the handle when 5xx outlast its retries", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValue(serverError(500));

      const finishing = handle.finish();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(await finishing).toEqual(err(expect.stringContaining("500")));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(5);
    });

    it("retries a final write after a network error", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValueOnce(networkError());

      const finishing = handle.finish();
      await vi.advanceTimersByTimeAsync(1000);

      expect(await finishing).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(2);
    });

    /** Telegram's answer to an edit of a message that is gone. */
    function messageToEditNotFound(): Error {
      return Object.assign(
        new Error(
          "Call to 'editMessageText' failed! (400: Bad Request: message to edit not found)",
        ),
        { error_code: 400, parameters: {} },
      );
    }

    it("sends the final text as a new message when the message to edit is gone", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValueOnce(messageToEditNotFound());

      expect(await handle.finish()).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(2);
      expect(mockBotApi.sendMessage).toHaveBeenLastCalledWith(42, "done", { parse_mode: "HTML" });
    });

    it("moves the stream to a new message when a preview finds its message gone", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("Hello"));
      mockBotApi.sendMessage.mockResolvedValueOnce({ message_id: 200 });
      mockBotApi.editMessageText.mockRejectedValueOnce(messageToEditNotFound());
      await vi.advanceTimersByTimeAsync(600);

      expect(await handle.push(text(" world"))).toEqual(ok(undefined));
      expect(mockBotApi.sendMessage).toHaveBeenLastCalledWith(42, "Hello world");
      expect(await handle.finish()).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 200, "Hello world", {
        parse_mode: "HTML",
      });
    });

    it("fails the handle when the new message fails too", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("done"));
      mockBotApi.editMessageText.mockRejectedValueOnce(messageToEditNotFound());
      mockBotApi.sendMessage.mockRejectedValueOnce(
        new Error("Call to 'sendMessage' failed! (403: Forbidden: bot was blocked by the user)"),
      );

      expect(await handle.finish()).toEqual(err(expect.stringContaining("bot was blocked")));
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(2);
    });

    it("waits out a 5xx on a streaming edit, then writes the latest text", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1");
      await handle.push(text("Hello"));

      mockBotApi.editMessageText.mockRejectedValueOnce(serverError(502));
      await vi.advanceTimersByTimeAsync(600);
      expect(await handle.push(text(" world"))).toEqual(ok(undefined));

      await vi.advanceTimersByTimeAsync(500);
      expect(await handle.push(text("!"))).toEqual(ok(undefined));
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(mockBotApi.editMessageText).toHaveBeenCalledTimes(2);
      expect(mockBotApi.editMessageText).toHaveBeenLastCalledWith(42, 100, "Hello world!");
    });

    it("fails on a rejected write and leaves the run, so a retry opens a fresh handle", async () => {
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");
      mockBotApi.sendMessage.mockRejectedValueOnce(
        new Error("Call to 'sendMessage' failed! (403: Forbidden: bot was blocked by the user)"),
      );

      const blocked = err(expect.stringContaining("bot was blocked by the user"));
      expect(await handle.push(text("Hello"))).toEqual(blocked);
      // A failed handle reports its failure and writes nothing more.
      expect(await handle.push(text(" again"))).toEqual(blocked);
      const image = JSON.stringify({ path: "generated/a.jpg", mediaType: "image/jpeg" });
      expect(
        await handle.push({ type: "tool_result", name: "generate_image", output: image }),
      ).toEqual(blocked);
      expect(mockBotApi.sendPhoto).not.toHaveBeenCalled();
      expect(await handle.finish()).toEqual(blocked);
      expect(await handle.abort("LLM failed")).toEqual(blocked);
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockBotApi.editMessageText).not.toHaveBeenCalled();

      const retry = await adapter.openStream("42", "run-1");
      expect(retry).not.toBe(handle);
      expect(await retry.push(text("Hello"))).toEqual(ok(undefined));
      expect(mockBotApi.sendMessage).toHaveBeenLastCalledWith(42, "Hello");
    });

    it("reports an append-only reply its finish could not send, which it never showed", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1", {
        chunkChars: 4000,
        allowEdits: false,
      });
      await handle.push(text("the whole reply"));
      mockBotApi.sendMessage.mockRejectedValueOnce(
        new Error("Call to 'sendMessage' failed! (400: Bad Request: chat not found)"),
      );

      expect(await handle.finish()).toEqual(err(expect.stringContaining("chat not found")));
      expect(mockBotApi.editMessageText).not.toHaveBeenCalled();
    });

    describe("media across a run's handles", () => {
      const image = {
        type: "tool_result",
        name: "generate_image",
        output: JSON.stringify({ path: "generated/a.jpg", mediaType: "image/jpeg" }),
      } as const;

      it("opens a handle per chat of a run, each with its own text and media", async () => {
        const adapter = await createStreamingAdapter();
        const first = await adapter.openStream("42", "run-1");
        const second = await adapter.openStream("43", "run-1");
        expect(second).not.toBe(first);

        await first.push(text("to 42"));
        await second.push(text("to 43"));
        await first.push(image);
        await second.push(image);
        await first.finish();

        expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "to 42");
        expect(mockBotApi.sendMessage).toHaveBeenCalledWith(43, "to 43");
        expect(mockBotApi.sendPhoto.mock.calls.map(([chatId]) => chatId)).toEqual([42, 43]);
        expect(first.sentMedia()).toEqual(["generated/a.jpg"]);
        expect(second.sentMedia()).toEqual(["generated/a.jpg"]);
        // The first chat's clean finish leaves the second's record and handle in place.
        expect(await adapter.openStream("43", "run-1")).toBe(second);
      });

      it("does not resend a photo from the handle that replaces a failed one", async () => {
        const adapter = await createStreamingAdapter();
        const first = await adapter.openStream("42", "run-1");
        await first.push(text("Drawing"));
        await first.push(image);
        mockBotApi.editMessageText.mockRejectedValueOnce(
          new Error("Call to 'editMessageText' failed! (400: Bad Request: chat not found)"),
        );
        await vi.advanceTimersByTimeAsync(600);
        expect(await first.push(text("…"))).toEqual(err(expect.stringContaining("chat not found")));

        const retry = await adapter.openStream("42", "run-1");
        expect(retry).not.toBe(first);
        await retry.push(text("Drawing"));
        await retry.push(image);

        expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(1);
      });

      it("forgets a run's media once its stream finishes", async () => {
        const adapter = await createStreamingAdapter();
        const first = await adapter.openStream("42", "run-1");
        await first.push(image);
        expect(await first.finish()).toEqual(ok(undefined));

        await (await adapter.openStream("42", "run-1")).push(image);

        expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(2);
      });

      it("reports a photo it sent, past a clean finish", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1");
        await handle.push(image);
        await handle.finish();

        expect(handle.sentMedia()).toEqual(["generated/a.jpg"]);
      });

      it("does not report a photo whose send failed", async () => {
        const adapter = await createStreamingAdapter();
        const handle = await adapter.openStream("42", "run-1");
        mockBotApi.sendPhoto.mockRejectedValueOnce(new Error("network blip"));

        expect(await handle.push(image)).toEqual(ok(undefined));
        await handle.finish();

        expect(handle.sentMedia()).toEqual([]);
      });

      it("reports from the replacing handle a photo the failed one sent", async () => {
        const adapter = await createStreamingAdapter();
        const first = await adapter.openStream("42", "run-1");
        await first.push(text("Drawing"));
        await first.push(image);
        mockBotApi.editMessageText.mockRejectedValueOnce(
          new Error("Call to 'editMessageText' failed! (400: Bad Request: chat not found)"),
        );
        await vi.advanceTimersByTimeAsync(600);
        await first.push(text("…"));

        const retry = await adapter.openStream("42", "run-1");
        await retry.push(text("Drawing"));
        await retry.finish();

        expect(retry.sentMedia()).toEqual(["generated/a.jpg"]);
      });
    });

    it("keeps the handle for the run while a rate-limited write waits", async () => {
      // A retry that reopens the stream mid-wait joins the same live message.
      const adapter = await createStreamingAdapter();
      const handle = await adapter.openStream("42", "run-1");
      await handle.push(text("Hello"));
      mockBotApi.editMessageText.mockRejectedValueOnce(tooManyRequests(3));
      await vi.advanceTimersByTimeAsync(600);
      await handle.push(text(" world"));

      expect(await adapter.openStream("42", "run-1")).toBe(handle);
    });

    it("stops the typing heartbeat when the handle fails mid-stream", async () => {
      const handle = await (await createStreamingAdapter()).openStream("42", "run-1", {
        chunkChars: 100,
        allowEdits: false,
      });
      mockBotApi.sendMessage.mockRejectedValueOnce(new Error("Bad Request: chat not found"));

      const para = "a".repeat(80);
      expect(await handle.push(text(`${para}\n\n${para}`))).toEqual(
        err(expect.stringContaining("chat not found")),
      );
      const kicks = mockBotApi.sendChatAction.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockBotApi.sendChatAction).toHaveBeenCalledTimes(kicks);
    });
  });

  describe("generated images (mid-stream)", () => {
    async function createAdapterWithAttachments() {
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
      const attachments = mockAttachmentStore({
        download: vi.fn().mockResolvedValue(Buffer.from([7, 8, 9])),
      });
      const result = await setup({
        channelId: "tg-ch",
        credentials: { token: "fake" },
        transport,
        attachments,
        boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
        linkPreviewsOff: async () => false,
      });
      return { adapter: result.adapter as unknown as TelegramAdapter, attachments };
    }

    it("sends generated image via sendPhoto on generate_image tool_result", async () => {
      const { adapter, attachments } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({
        type: "tool_result",
        name: "generate_image",
        output: JSON.stringify({
          path: "generated/abc.jpg",
          mediaType: "image/jpeg",
        }),
      });

      expect(attachments.download).toHaveBeenCalledWith("generated/abc.jpg");
      expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(1);
      const [chatId, inputFile] = mockBotApi.sendPhoto.mock.calls[0] ?? [];
      expect(chatId).toBe(42);
      const file = inputFile as { data: Buffer; filename: string };
      expect(file.data).toEqual(Buffer.from([7, 8, 9]));
      expect(file.filename).toBe("image.jpg");
    });

    it("dedups generate_image tool_result within the same run", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      const event = {
        type: "tool_result" as const,
        name: "generate_image",
        output: JSON.stringify({ path: "generated/abc.jpg", mediaType: "image/jpeg" }),
      };
      await handle.push(event);
      await handle.push(event);

      expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(1);
    });

    it("retries the image after a failed sendPhoto (dedup only marks success)", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      const event = {
        type: "tool_result" as const,
        name: "generate_image",
        output: JSON.stringify({ path: "generated/abc.jpg", mediaType: "image/jpeg" }),
      };

      // First attempt: sendPhoto throws — dedup must not block the retry
      mockBotApi.sendPhoto.mockRejectedValueOnce(new Error("network blip"));
      await handle.push(event);
      // Second attempt: should succeed
      await handle.push(event);

      expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(2);
    });

    it("different runId delivers independently", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle1 = await adapter.openStream("42", "run-1");
      const handle2 = await adapter.openStream("42", "run-2");

      const event = {
        type: "tool_result" as const,
        name: "generate_image",
        output: JSON.stringify({ path: "generated/abc.jpg", mediaType: "image/jpeg" }),
      };
      await handle1.push(event);
      await handle2.push(event);

      expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(2);
    });

    it("skips tool_result with isError=true", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({
        type: "tool_result",
        name: "generate_image",
        output: JSON.stringify({ path: "generated/x.jpg", mediaType: "image/jpeg" }),
        isError: true,
      });

      expect(mockBotApi.sendPhoto).not.toHaveBeenCalled();
    });

    it("ignores tool_result from other tools", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({
        type: "tool_result",
        name: "web_search",
        output: JSON.stringify({ path: "something", mediaType: "image/jpeg" }),
      });

      expect(mockBotApi.sendPhoto).not.toHaveBeenCalled();
    });

    it("handles non-JSON output gracefully", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({
        type: "tool_result",
        name: "generate_image",
        output: "not json",
      });

      expect(mockBotApi.sendPhoto).not.toHaveBeenCalled();
    });

    it("strips the tool_start placeholder from accumulated text after photo delivery", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      // Emit the same sequence the agent loop produces: intro text,
      // tool_start (adds placeholder), tool_result (sends photo),
      // closing text, finish (final edit with HTML render).
      await handle.push({ type: "text_delta", text: "Here's the image." });
      await handle.push({ type: "tool_start", id: "t1", name: "generate_image", input: {} });
      await handle.push({
        type: "tool_result",
        name: "generate_image",
        output: JSON.stringify({ path: "generated/abc.jpg", mediaType: "image/jpeg" }),
      });
      await handle.push({ type: "text_delta", text: " Enjoy!" });
      await handle.finish();

      // The final edit must not contain the "🔍 generate_image..." placeholder.
      // (renderTelegramHtml may escape some characters; we only assert the
      // placeholder is gone and the surrounding text is preserved.)
      const lastEdit = mockBotApi.editMessageText.mock.calls.at(-1);
      const editedText = lastEdit?.[2] as string;
      expect(editedText).not.toContain("🔍 generate_image");
      expect(editedText).toContain("the image");
      expect(editedText).toContain("Enjoy");
    });

    it("deliver (batch path) sends images alongside text", async () => {
      const { adapter } = await createAdapter();
      await adapter.deliver("42", {
        text: "here it is",
        parseMode: "HTML",
        images: [
          { data: Buffer.from([1, 2, 3]), mediaType: "image/png", path: "generated/a.png" },
          { data: Buffer.from([4, 5, 6]), mediaType: "image/jpeg", path: "generated/b.jpg" },
        ],
      });

      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "here it is", {
        parse_mode: "HTML",
      });
      expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(2);
      const call0 = expectDefined(mockBotApi.sendPhoto.mock.calls[0], "sendPhoto call 0");
      const call1 = expectDefined(mockBotApi.sendPhoto.mock.calls[1], "sendPhoto call 1");
      expect((call0[1] as { filename: string }).filename).toBe("image.png");
      expect((call1[1] as { filename: string }).filename).toBe("image.jpg");
    });
  });

  describe("act", () => {
    it("edits a resolved boundary prompt to its outcome through the bot", async () => {
      // The edit itself is covered in boundary-prompt-editor.test.ts; this
      // pins the dispatch and the (chatId, messageId, text) order.
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "edit_boundary_prompt",
        boundaryId: "b-1",
        platformAddress: "42",
        promptMessageId: "9001",
        reason: "user_fresh",
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "edit_boundary_prompt",
        outcome: "edited",
      });
      expect(mockBotApi.editMessageText).toHaveBeenCalledWith(
        "42",
        9001,
        "✦ Started a fresh chat.",
        { reply_markup: { inline_keyboard: [] } },
      );
    });

    it("posts a scheduled skill's result to the session's chat through the bot", async () => {
      // The text's treatment is covered in skill-result-poster.test.ts.
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_skill_result",
        platformAddress: "42",
        messageId: "r-1",
        conversationId: "c-1",
        text: "EUR 1.09",
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "post_skill_result",
        outcome: "posted",
      });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "EUR 1.09");
    });

    it("posts a parked pipeline gate's keyboard to the session's chat through the bot", async () => {
      // The message and keyboard are covered in pipeline-gate-poster.test.ts;
      // this pins the dispatch and the numeric chat id.
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_pipeline_gate",
        platformAddress: "42",
        runId: "run-1",
        gateKey: "run-1:1:0",
        pipelineName: "issue-to-pr",
        stageId: "approve",
        prompt: "Approve the plan?",
        timeoutMs: 3_600_000,
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "post_pipeline_gate",
        outcome: "posted",
      });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        expect.stringContaining("Approve the plan?"),
        { reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) }) },
      );
    });

    it("posts a pipeline's preview to the session's chat with a button for that version", async () => {
      // The splitting is covered in pipeline-activation-poster.test.ts.
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_pipeline_activation",
        platformAddress: "42",
        definitionId: "01936e11-0000-7000-8000-000000000001",
        token: "0123456789abcdef",
        name: "issue-to-pr",
        version: 3,
        preview: "Pipeline: issue-to-pr",
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "post_pipeline_activation",
        outcome: "posted",
      });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        expect.stringContaining("Pipeline: issue-to-pr"),
        { reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) }) },
      );
    });

    it("posts a notice to the session's chat through the bot", async () => {
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_notice",
        platformAddress: "42",
        text: "A stage has fewer tools.",
      });

      expect(verdict).toEqual({ kind: "performed", action: "post_notice", outcome: "posted" });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(42, "A stage has fewer tools.");
    });

    it("posts a coding task's failure to the session's chat through the bot", async () => {
      // The text is covered in coding-failure-notice-poster.test.ts.
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_coding_failure",
        platformAddress: "42",
        taskId: "task-1",
        reason: "presubmit_refused",
        detail: "ruff: E501",
        branch: "cogmo/abc12345",
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "post_coding_failure",
        outcome: "posted",
      });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        "❌ The pre-submit refused the skill: ruff: E501\nBranch: cogmo/abc12345",
      );
    });

    it("posts a skill draft's card with its buttons", async () => {
      // The text is covered in draft-card-poster.test.ts.
      const { adapter } = await createAdapter();
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_skill_draft_card",
        platformAddress: "42",
        draftId: FIXTURE_DEPLOY_ID,
        parkSeq: 1,
        skillName: "echo",
        card: {
          kind: "stuck",
          reason: "main_moved",
          findings: [],
          taskFailure: null,
          canRetry: true,
        },
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "post_skill_draft_card",
        outcome: "posted",
      });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        expect.stringContaining("Skill echo"),
        {
          reply_markup: buildDraftCardKeyboard({ draftId: FIXTURE_DEPLOY_ID, parkSeq: 1 }, [
            "retry",
            "abandon",
          ]),
        },
      );
    });

    it("posts a skill deploy outcome with its buttons", async () => {
      const adapter = new TelegramAdapter(new MockBot("fake"), mockAttachmentStore(), null);
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "post_skill_deploy_outcome",
        platformAddress: "42",
        outcome: {
          status: "pending_approval",
          skillId: FIXTURE_SKILL_ID,
          deployId: FIXTURE_DEPLOY_ID,
          skillName: "echo",
          riskTier: "approve",
          gitSha: "abc1234",
          facts: deployFactsFixture(),
        },
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "post_skill_deploy_outcome",
        outcome: "posted",
      });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        expect.stringContaining("Skill deploy awaiting approval: echo"),
        { reply_markup: buildSkillsApprovalKeyboard(FIXTURE_DEPLOY_ID) },
      );
    });

    it("follows a coding task through its follower", async () => {
      const follow = vi.fn(() => "following" as const);
      const adapter = new TelegramAdapter(new MockBot("fake"), mockAttachmentStore(), { follow });
      const act = expectDefined(adapter.act, "act").bind(adapter);

      const verdict = await act({
        kind: "follow_coding_task",
        platformAddress: "42",
        taskId: "task-1",
      });

      expect(verdict).toEqual({
        kind: "performed",
        action: "follow_coding_task",
        outcome: "following",
      });
      expect(follow).toHaveBeenCalledWith(
        expect.objectContaining({ platformAddress: "42", taskId: "task-1" }),
      );
    });

    it("answers unsupported to a coding follow when coding isn't wired", async () => {
      const adapter = new TelegramAdapter(new MockBot("fake"), mockAttachmentStore(), null);
      const act = expectDefined(adapter.act, "act").bind(adapter);

      expect(
        await act({ kind: "follow_coding_task", platformAddress: "42", taskId: "task-1" }),
      ).toEqual({ kind: "unsupported" });
    });
  });

  describe("sendVoice", () => {
    it("delivers OGG via Telegram's sendVoice (voice-bubble UI)", async () => {
      const { adapter } = await createAdapter();
      const adapterAny = adapter as unknown as {
        sendVoice: (addr: string, audio: { audio: Buffer; mediaType: string }) => Promise<void>;
      };
      const audio = { audio: Buffer.from([1, 2, 3]), mediaType: "audio/ogg" };

      await adapterAny.sendVoice("42", audio);

      expect(mockBotApi.sendVoice).toHaveBeenCalledTimes(1);
      const [chatId, file] = mockBotApi.sendVoice.mock.calls[0]!;
      expect(chatId).toBe(42);
      expect((file as { filename: string }).filename).toBe("voice.ogg");
      expect((file as { data: Buffer }).data).toEqual(audio.audio);
      expect(mockBotApi.sendAudio).not.toHaveBeenCalled();
    });

    it("treats audio/opus the same as audio/ogg", async () => {
      const { adapter } = await createAdapter();
      const adapterAny = adapter as unknown as {
        sendVoice: (addr: string, audio: { audio: Buffer; mediaType: string }) => Promise<void>;
      };
      await adapterAny.sendVoice("42", {
        audio: Buffer.from([]),
        mediaType: "audio/opus",
      });
      expect(mockBotApi.sendVoice).toHaveBeenCalledTimes(1);
      expect(mockBotApi.sendAudio).not.toHaveBeenCalled();
    });

    it("falls back to sendAudio for non-Opus formats (e.g. MP3)", async () => {
      const { adapter } = await createAdapter();
      const adapterAny = adapter as unknown as {
        sendVoice: (addr: string, audio: { audio: Buffer; mediaType: string }) => Promise<void>;
      };
      await adapterAny.sendVoice("42", {
        audio: Buffer.from([0xff, 0xfb]),
        mediaType: "audio/mpeg",
      });
      expect(mockBotApi.sendAudio).toHaveBeenCalledTimes(1);
      expect(mockBotApi.sendVoice).not.toHaveBeenCalled();
    });
  });

  describe("deliver over Telegram's message cap", () => {
    it("splits a long reply into messages that each fit", async () => {
      const { adapter } = await createAdapter();
      const paragraph = `<b>${"x".repeat(1000)}</b>`;
      const text = Array.from({ length: 9 }, () => paragraph).join("\n\n");

      await adapter.deliver("42", { text, parseMode: "HTML" });

      const bodies = mockBotApi.sendMessage.mock.calls.map((call) => String(call[1]));
      expect(bodies.length).toBeGreaterThan(1);
      for (const body of bodies) expect(body.length).toBeLessThanOrEqual(4096);
      expect(bodies.join("\n\n")).toBe(text);
      for (const call of mockBotApi.sendMessage.mock.calls) {
        expect(call[2]).toEqual({ parse_mode: "HTML" });
      }
    });

    it("falls back to plain text for a part whose HTML the split broke", async () => {
      const { adapter } = await createAdapter();
      const text = `${"a".repeat(3000)}\n\n<pre>${"b".repeat(2000)}\n\n${"c".repeat(2000)}</pre>`;
      mockBotApi.sendMessage.mockImplementation(
        async (_chat: number, body: string, opts?: object) => {
          if (opts !== undefined && body.split("<pre>").length !== body.split("</pre>").length) {
            throw new Error("Bad Request: can't parse entities: unclosed tag");
          }
          return { message_id: 100 };
        },
      );

      await adapter.deliver("42", { text, parseMode: "HTML" });

      const sent = mockBotApi.sendMessage.mock.calls.map((call) => String(call[1]));
      expect(sent.join("")).toContain("c".repeat(2000));
      mockBotApi.sendMessage.mockReset().mockResolvedValue({ message_id: 100 });
    });
  });

  // deliver() (the non-streaming batch send path) has its own try/catch that
  // mirrors finish()'s HTML-parse fallback. Streaming already has a test
  // ("finish falls back to plain text when HTML parse fails"); this covers
  // the non-stream code path used by tool-result documents, voice fallbacks,
  // and any direct deliver() caller.
  describe("deliver HTML parse fallback", () => {
    it("retries with stripped tags when sendMessage throws 'can't parse entities'", async () => {
      const { adapter } = await createAdapter();
      mockBotApi.sendMessage
        .mockRejectedValueOnce(new Error("can't parse entities at byte offset 17"))
        .mockResolvedValueOnce({ message_id: 200 });

      await adapter.deliver("42", {
        text: "<b>bold</b> and <broken",
        parseMode: "HTML",
      });

      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(2);
      const first = mockBotApi.sendMessage.mock.calls[0];
      const second = mockBotApi.sendMessage.mock.calls[1];
      // First call: HTML attempt with parse_mode
      expect(first?.[2]).toEqual({ parse_mode: "HTML" });
      // Second call: stripped, no parse_mode option
      expect(second?.[1]).not.toContain("<b>");
      expect(second?.[1]).toContain("bold");
      expect(second?.[2]).toBeUndefined();
    });

    it("rethrows unrelated sendMessage errors (no silent swallow)", async () => {
      const { adapter } = await createAdapter();
      mockBotApi.sendMessage.mockRejectedValueOnce(new Error("403 Forbidden: bot was blocked"));

      await expect(adapter.deliver("42", { text: "anything", parseMode: "HTML" })).rejects.toThrow(
        "403 Forbidden",
      );
      // Did NOT fall through to a second attempt — the fallback is HTML-specific.
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(1);
    });
  });

  // Generated-document delivery via the streaming handle's `send_document`
  // tool_result path — mirrors the generated-image tests but exercises the
  // sendDocument code path that was uncovered.
  describe("generated documents (mid-stream)", () => {
    async function createAdapterWithAttachments(downloadImpl?: typeof Buffer.from) {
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
      const attachments = mockAttachmentStore({
        download: vi
          .fn()
          .mockResolvedValue(downloadImpl ? downloadImpl([1, 2, 3]) : Buffer.from([1, 2, 3])),
      });
      const result = await setup({
        channelId: "tg-ch",
        credentials: { token: "fake" },
        transport,
        attachments,
        boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
        linkPreviewsOff: async () => false,
      });
      return { adapter: result.adapter as unknown as TelegramAdapter, attachments };
    }

    it("sends generated document via sendDocument with the provided filename", async () => {
      const { adapter, attachments } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({
        type: "tool_result",
        name: "send_document",
        output: JSON.stringify({
          path: "generated/report.pdf",
          mediaType: "application/pdf",
          name: "report.pdf",
        }),
      });

      expect(attachments.download).toHaveBeenCalledWith("generated/report.pdf");
      expect(mockBotApi.sendDocument).toHaveBeenCalledTimes(1);
      const [chatId, inputFile] = mockBotApi.sendDocument.mock.calls[0] ?? [];
      expect(chatId).toBe(42);
      const file = inputFile as { data: Buffer; filename: string };
      expect(file.data).toEqual(Buffer.from([1, 2, 3]));
      // The filename surfaces in Telegram's UI — must match what the LLM picked.
      expect(file.filename).toBe("report.pdf");
    });

    it("dedups send_document tool_result within the same run", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");
      const event = {
        type: "tool_result" as const,
        name: "send_document",
        output: JSON.stringify({
          path: "generated/x.pdf",
          mediaType: "application/pdf",
          name: "x.pdf",
        }),
      };
      await handle.push(event);
      await handle.push(event);

      expect(mockBotApi.sendDocument).toHaveBeenCalledTimes(1);
    });

    it("retries the document after a failed sendDocument (dedup only marks success)", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");
      const event = {
        type: "tool_result" as const,
        name: "send_document",
        output: JSON.stringify({
          path: "generated/x.pdf",
          mediaType: "application/pdf",
          name: "x.pdf",
        }),
      };

      mockBotApi.sendDocument.mockRejectedValueOnce(new Error("network blip"));
      await handle.push(event);
      await handle.push(event);

      expect(mockBotApi.sendDocument).toHaveBeenCalledTimes(2);
    });

    it("skips when payload is malformed (missing fields → parser returns null)", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      // Missing `name` — parser rejects.
      await handle.push({
        type: "tool_result",
        name: "send_document",
        output: JSON.stringify({ path: "p", mediaType: "application/pdf" }),
      });
      // Not JSON at all.
      await handle.push({
        type: "tool_result",
        name: "send_document",
        output: "not json",
      });

      expect(mockBotApi.sendDocument).not.toHaveBeenCalled();
    });

    it("skips tool_result with isError=true", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({
        type: "tool_result",
        name: "send_document",
        output: JSON.stringify({
          path: "x.pdf",
          mediaType: "application/pdf",
          name: "x.pdf",
        }),
        isError: true,
      });

      expect(mockBotApi.sendDocument).not.toHaveBeenCalled();
    });

    it("strips the send_document placeholder from accumulated text after delivery", async () => {
      const { adapter } = await createAdapterWithAttachments();
      const handle = await adapter.openStream("42", "run-1");

      await handle.push({ type: "text_delta", text: "Here's your file." });
      await handle.push({ type: "tool_start", id: "t1", name: "send_document", input: {} });
      await handle.push({
        type: "tool_result",
        name: "send_document",
        output: JSON.stringify({
          path: "generated/x.pdf",
          mediaType: "application/pdf",
          name: "x.pdf",
        }),
      });
      await handle.push({ type: "text_delta", text: " Done." });
      await handle.finish();

      const lastEdit = mockBotApi.editMessageText.mock.calls.at(-1);
      const editedText = lastEdit?.[2] as string;
      expect(editedText).not.toContain("🔍 send_document");
      expect(editedText).toContain("your file");
      expect(editedText).toContain("Done");
    });
  });
});
