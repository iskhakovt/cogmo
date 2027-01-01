import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QuestionOutcome } from "../../../agent/question.js";
import { buildMcpToolKeyboard, MCP_TOOL_CALLBACK_REGEX } from "../../../mcp/tool-keyboard.js";
import { SKILLS_DEPLOY_CALLBACK_REGEX } from "../../../skills/skills-keyboard.js";
import { expectDefined } from "../../../test/assertions.js";
import { mockAttachmentStore, mockTransport } from "../../../test/factories.js";
import { botApiError, handlers, resetGrammyMock } from "../../../test/telegram/grammy-mock.js";
import { captureLogLines, createAdapter } from "../../../test/telegram/harness.js";
import { showsToolChangeWhole } from "./commands/mcp.js";
import { setup } from "./index.js";
import { showsDeployWhole } from "./skills-deploy-outcome-poster.js";

vi.mock("grammy", async () => (await import("../../../test/telegram/grammy-mock.js")).grammyModule);

describe("registerCallbackQueries", () => {
  beforeEach(() => {
    resetGrammyMock();
  });

  // Inline-keyboard callbackQuery handlers are wired with one regex per
  // keyboard (skill deploy, changed tool), and every other button by one last route. The pure handler logic
  // lives in commands/keyboard-callbacks.ts and is tested there; this block exercises the
  // adapter-side wiring — does the registered handler dispatch to the right
  // transport call, edit the original message, send the toast, and (where
  // applicable) reply with the follow-up? A regex shape or parse* signature
  // drift would silently brick the buttons without this coverage.
  describe("callback query dispatch", () => {
    // Pinned UUIDs for callback data — must match the regex shape.
    const TASK_ID = "00000000-0000-0000-0000-000000000001";
    const PENDING_ID = "00000000-0000-0000-0000-000000000002";
    const SKILL_ID = "00000000-0000-0000-0000-000000000003";
    const REPLACED: QuestionOutcome = {
      toast: "Approved",
      question: { kind: "replace", text: "Plan approved." },
    };

    function makeCallbackCtx(data: string, fromId = 111) {
      return {
        from: { id: fromId },
        chat: { id: 555 },
        callbackQuery: { data },
        editMessageText: vi.fn().mockResolvedValue({}),
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
        reply: vi.fn().mockResolvedValue({}),
      };
    }

    it("skill approval: approve → skills.approveDeploy, edit shows skill name + git sha", async () => {
      const { transport } = await createAdapter();
      const ctx = makeCallbackCtx(`skill:${PENDING_ID}:approve`);

      const handler = handlers.get(`callbackQuery:${SKILLS_DEPLOY_CALLBACK_REGEX.source}`);
      await handler(ctx);

      expect(transport.skills.approveDeploy).toHaveBeenCalledWith(
        PENDING_ID,
        "111",
        "555",
        showsDeployWhole,
      );
      const editArgs = ctx.editMessageText.mock.calls[0];
      expect(editArgs?.[0]).toContain("echo"); // skillName from mock
      expect(editArgs?.[0]).toContain("abc1234"); // gitSha from mock
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Approved" });
    });

    it("skill deploy: a rejected tap answers with a toast and leaves the keyboard", async () => {
      const { transport } = await createAdapter({
        skills: {
          ...mockTransport().skills,
          approveDeploy: vi.fn().mockResolvedValue(err({ code: "identity_rejected" })),
        },
      });
      const ctx = makeCallbackCtx(`skill:${PENDING_ID}:approve`);

      const handler = handlers.get(`callbackQuery:${SKILLS_DEPLOY_CALLBACK_REGEX.source}`);
      await handler(ctx);

      expect(transport.skills.approveDeploy).toHaveBeenCalled();
      expect(ctx.editMessageText).not.toHaveBeenCalled();
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: "You're not authorized on this bot.",
      });
    });

    it("changed MCP tool: a tap approves that version, and the change stays readable", async () => {
      const { transport } = await createAdapter();
      vi.mocked(transport.mcp.approveTool).mockResolvedValue(ok({ toolName: "create_pr" }));
      const { inline_keyboard } = buildMcpToolKeyboard({
        pinId: PENDING_ID,
        schemaHash: "ab".repeat(32),
      });
      const data = expectDefined(inline_keyboard[0]?.[0], "button").callback_data;
      const ctx = {
        ...makeCallbackCtx(data),
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
      };

      await handlers.get(`callbackQuery:${MCP_TOOL_CALLBACK_REGEX.source}`)(ctx);

      expect(transport.mcp.approveTool).toHaveBeenCalledWith(
        "111",
        { pinId: PENDING_ID, revision: "ab".repeat(20) },
        showsToolChangeWhole,
      );
      expect(ctx.editMessageReplyMarkup).toHaveBeenCalledWith({
        reply_markup: { inline_keyboard: [] },
      });
      expect(ctx.editMessageText).not.toHaveBeenCalled();
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: 'Tool "create_pr" approved.' });
      expect(ctx.reply).toHaveBeenCalledWith('Tool "create_pr" approved.');
    });

    it("skill approval: a tap with no chat is answered, not dispatched", async () => {
      const { transport } = await createAdapter();
      const { chat: _chat, ...ctx } = makeCallbackCtx(`skill:${PENDING_ID}:approve`);

      const handler = handlers.get(`callbackQuery:${SKILLS_DEPLOY_CALLBACK_REGEX.source}`);
      await handler(ctx);

      expect(transport.skills.approveDeploy).not.toHaveBeenCalled();
      expect(ctx.answerCallbackQuery).toHaveBeenCalledTimes(1);
    });

    it("skill approval: deny → skills.denyDeploy", async () => {
      const { transport } = await createAdapter();
      const ctx = makeCallbackCtx(`skill:${PENDING_ID}:deny`);

      const handler = handlers.get(`callbackQuery:${SKILLS_DEPLOY_CALLBACK_REGEX.source}`);
      await handler(ctx);

      expect(transport.skills.denyDeploy).toHaveBeenCalledWith(PENDING_ID, "111");
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Denied" });
    });

    it("skill deploy: disable → skills.disableById with the skill id, edit names the skill", async () => {
      const { transport } = await createAdapter();
      const ctx = makeCallbackCtx(`skill:${SKILL_ID}:disable`);

      const handler = handlers.get(`callbackQuery:${SKILLS_DEPLOY_CALLBACK_REGEX.source}`);
      await handler(ctx);

      expect(transport.skills.disableById).toHaveBeenCalledWith(SKILL_ID, "111");
      expect(ctx.editMessageText).toHaveBeenCalledWith(
        "🚫 Skill echo disabled. /enable echo re-enables it.",
        { reply_markup: { inline_keyboard: [] } },
      );
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Disabled" });
    });

    // Telegram refuses an answer over 200 characters, leaving the button
    // spinning; these refusals keep the keyboard, so the toast is all the
    // tapper sees.
    it.each([
      {
        action: "rollback",
        method: "rollbackDeploy",
        error: { code: "skill_rollback_failed", deployId: PENDING_ID, reason: "x".repeat(300) },
        prefix: "Roll back failed: x",
      },
      {
        action: "approve",
        method: "approveDeploy",
        error: {
          code: "skill_deploy_register_failed",
          pendingId: PENDING_ID,
          reason: "x".repeat(300),
        },
        prefix: "Approve failed: x",
      },
    ] as const)(
      "skill deploy: a $action refusal's long reason is cut to Telegram's toast cap",
      async ({ action, method, error, prefix }) => {
        const skills = { ...mockTransport().skills };
        skills[method] = vi.fn().mockResolvedValue(err(error));
        await createAdapter({ skills });
        const ctx = makeCallbackCtx(`skill:${PENDING_ID}:${action}`);

        const handler = handlers.get(`callbackQuery:${SKILLS_DEPLOY_CALLBACK_REGEX.source}`);
        await handler(ctx);

        expect(ctx.editMessageText).not.toHaveBeenCalled();
        const text = expectDefined(ctx.answerCallbackQuery.mock.calls[0], "answer")[0].text;
        expect(text).toHaveLength(200);
        expect(text.startsWith(prefix)).toBe(true);
        expect(text.endsWith("…")).toBe(true);
      },
    );

    it.each([
      ["a plan's", `plan:${TASK_ID}:approve`],
      ["a draft card's", `draft:${TASK_ID}:approve:2`],
      ["a gate's", `pipe3:${TASK_ID}:approve:0a1b2c3d`],
      ["a gate's of 4.1.0", `pipe2:${TASK_ID}:approve:0a1b2c3d`],
      ["a gate's in the slug form", `pipe:${TASK_ID}:cancel:0a1b2c3d`],
      ["an activation's", `pipeact:${TASK_ID}:0123456789abcdef`],
      ["one no feature reads", "gone:1"],
    ])("hands a button to whoever asked: %s", async (_what, data) => {
      const { transport } = await createAdapter();
      const ctx = makeCallbackCtx(data);

      await handlers.get("on:callback_query:data")(ctx);

      expect(transport.questions.answer).toHaveBeenCalledExactlyOnceWith(data, "111");
    });

    it.each<[QuestionOutcome["question"], { edit?: string; clears: boolean; reply?: string }]>([
      [{ kind: "keep" }, { clears: false }],
      [
        { kind: "replace", text: "Sent." },
        { edit: "Sent.", clears: false },
      ],
      [
        { kind: "replace", text: "Revised.", followUp: "What should change?" },
        { edit: "Revised.", clears: false, reply: "What should change?" },
      ],
      [
        { kind: "follow", text: "Active." },
        { clears: true, reply: "Active." },
      ],
    ])("shows an answer: %o", async (question, shown) => {
      const { transport } = await createAdapter();
      vi.mocked(transport.questions.answer).mockResolvedValue({ toast: "Toast", question });
      const ctx = makeCallbackCtx("pipe2:x");

      await handlers.get("on:callback_query:data")(ctx);

      const cleared = { reply_markup: { inline_keyboard: [] } };
      expect(ctx.editMessageText.mock.calls).toEqual(
        shown.edit === undefined ? [] : [[shown.edit, cleared]],
      );
      expect(ctx.editMessageReplyMarkup.mock.calls).toEqual(shown.clears ? [[cleared]] : []);
      expect(ctx.reply.mock.calls).toEqual(shown.reply === undefined ? [] : [[shown.reply]]);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({ text: "Toast" });
    });

    describe("a question asked again", () => {
      const asked = { text: "x".repeat(5_000), buttons: [{ label: "Yes", code: "pipe3:y" }] };
      async function tapCut(reply: ReturnType<typeof vi.fn>) {
        const { transport } = await createAdapter();
        vi.mocked(transport.questions.answer).mockResolvedValue({
          toast: "Cut short",
          question: { kind: "ask", text: "It follows in full.", asked },
        });
        const ctx = { ...makeCallbackCtx("pipe2:x"), reply };
        return { ctx, tapped: handlers.get("on:callback_query:data")(ctx) };
      }

      it("is posted whole, its buttons last, before the old message gives way", async () => {
        const reply = vi.fn().mockResolvedValue({ message_id: 7 });
        const { ctx, tapped } = await tapCut(reply);
        await tapped;

        expect(reply.mock.calls.map(([text]) => text).join("")).toBe(asked.text);
        expect(reply.mock.calls.map(([, opts]) => opts?.reply_markup !== undefined)).toEqual([
          false,
          true,
        ]);
        expect(ctx.editMessageText).toHaveBeenCalledExactlyOnceWith("It follows in full.", {
          reply_markup: { inline_keyboard: [] },
        });
        expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({ text: "Cut short" });
      });

      it("leaves the old message as it was when it can't be posted whole", async () => {
        const reply = vi
          .fn()
          .mockResolvedValueOnce({ message_id: 7 })
          .mockRejectedValueOnce(new Error("x"));
        const { ctx, tapped } = await tapCut(reply);
        await expect(tapped).rejects.toThrow("x");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({ text: "Cut short" });
        expect(ctx.editMessageText).not.toHaveBeenCalled();
      });
    });

    it.each<[string, QuestionOutcome["question"], string[]]>([
      ["an activation's", { kind: "follow", text: "Active." }, ["Active."]],
      [
        "a cut question's",
        { kind: "ask", text: "It follows.", asked: { text: "All of it.", buttons: [] } },
        ["All of it."],
      ],
    ])("shows %s answer though Telegram finds the tap too old", async (_what, question, sent) => {
      const { transport } = await createAdapter();
      vi.mocked(transport.questions.answer).mockResolvedValue({ toast: "Toast", question });
      const ctx = makeCallbackCtx("pipe2:x");
      ctx.answerCallbackQuery = vi
        .fn()
        .mockRejectedValueOnce(botApiError("answerCallbackQuery", 400, "query is too old"));

      await handlers.get("on:callback_query:data")(ctx);

      expect(ctx.reply.mock.calls.map(([text]) => text)).toEqual(sent);
      const edits = [...ctx.editMessageText.mock.calls, ...ctx.editMessageReplyMarkup.mock.calls];
      expect(edits).toHaveLength(1);
    });

    it("ignores that the message already reads so, as after a double tap", async () => {
      const { transport } = await createAdapter();
      vi.mocked(transport.questions.answer).mockResolvedValue(REPLACED);
      const ctx = makeCallbackCtx(`plan:${TASK_ID}:approve`);
      ctx.editMessageText = vi.fn().mockRejectedValueOnce(new Error("message is not modified"));
      const lines = captureLogLines();

      await handlers.get("on:callback_query:data")(ctx);

      expect(lines.filter((l) => l.includes("failed to edit"))).toEqual([]);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Approved" });
    });

    it("logs a failed edit's name and code, and none of the message it carried", async () => {
      const { transport } = await createAdapter();
      vi.mocked(transport.questions.answer).mockResolvedValue(REPLACED);
      const ctx = makeCallbackCtx(`plan:${TASK_ID}:approve`);
      ctx.editMessageText = vi
        .fn()
        .mockRejectedValueOnce(botApiError("editMessageText", 400, "PLANTED-TEXT"));
      const lines = captureLogLines();

      await handlers.get("on:callback_query:data")(ctx);

      const line = expectDefined(
        lines.find((l) => l.includes("failed to edit an answered question")),
        "log line",
      );
      expect(JSON.parse(line)).toMatchObject({ err: { name: "GrammyError", code: 400 } });
      expect(lines.join("")).not.toContain("PLANTED-TEXT");
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Approved" });
    });
  });

  describe("boundary hold", () => {
    async function createAdapterWithBoundary(
      boundaryOverrides: Partial<ReturnType<typeof mockTransport>["boundary"]>,
    ) {
      const boundary = {
        peek: vi.fn().mockResolvedValue(null),
        findActive: vi.fn().mockResolvedValue(null),
        start: vi.fn().mockResolvedValue({ boundaryId: "boundary-77" }),
        append: vi.fn().mockResolvedValue(undefined),
        resolve: vi.fn().mockResolvedValue(
          ok({
            sessionId: "session-resolved",
            conversationId: "conv-resolved",
            drainedInboundCount: 1,
            platformAddress: "42",
          }),
        ),
        ...boundaryOverrides,
      };
      // resolveSession returns null so the adapter takes the rotation path.
      const transport = mockTransport({
        resolveSession: vi.fn().mockResolvedValue(null),
        boundary,
        createConversation: vi.fn().mockResolvedValue(
          ok({
            id: "session-fresh",
            channelId: "tg-ch",
            platformAddress: "42",
            conversationId: "conv-fresh",
            status: "active",
            receive: "routed",
            profileName: "assistant",
          }),
        ),
        emit: vi.fn().mockResolvedValue(ok(undefined)),
      });
      await setup({
        channelId: "tg-ch",
        credentials: { token: "fake" },
        transport,
        attachments: mockAttachmentStore(),
        boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
        linkPreviewsOff: async () => false,
      });
      return { transport };
    }

    it("resume callback invokes boundary.resolve with resume-prior and clears the keyboard", async () => {
      const { transport } = await createAdapterWithBoundary({});
      const callbackHandler = handlers.get(
        "callbackQuery:^boundary:([0-9a-f-]{36}):(resume|fresh)$",
      )!;
      const ctx = {
        match: [
          "boundary:abcdef01-1234-7000-8000-000000000001:resume",
          "abcdef01-1234-7000-8000-000000000001",
          "resume",
        ],
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
      };
      await callbackHandler(ctx);

      expect(transport.boundary.resolve).toHaveBeenCalledWith({
        boundaryId: "abcdef01-1234-7000-8000-000000000001",
        choice: { kind: "resume-prior" },
        reason: "user_resume",
      });
      expect(ctx.editMessageReplyMarkup).toHaveBeenCalledWith({
        reply_markup: { inline_keyboard: [] },
      });
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: expect.stringContaining("Picking up"),
      });
    });

    it("fresh callback invokes boundary.resolve with fresh", async () => {
      const { transport } = await createAdapterWithBoundary({});
      const callbackHandler = handlers.get(
        "callbackQuery:^boundary:([0-9a-f-]{36}):(resume|fresh)$",
      )!;
      const ctx = {
        match: [
          "boundary:abcdef01-1234-7000-8000-000000000001:fresh",
          "abcdef01-1234-7000-8000-000000000001",
          "fresh",
        ],
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
      };
      await callbackHandler(ctx);

      expect(transport.boundary.resolve).toHaveBeenCalledWith({
        boundaryId: "abcdef01-1234-7000-8000-000000000001",
        choice: { kind: "fresh" },
        reason: "user_fresh",
      });
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: expect.stringContaining("Starting fresh"),
      });
    });

    it("callback handler surfaces 'Already resolved' when the hold is gone", async () => {
      await createAdapterWithBoundary({
        resolve: vi.fn().mockResolvedValue(err({ code: "boundary_not_found" })),
      });
      const callbackHandler = handlers.get(
        "callbackQuery:^boundary:([0-9a-f-]{36}):(resume|fresh)$",
      )!;
      const ctx = {
        match: [
          "boundary:abcdef01-1234-7000-8000-000000000001:fresh",
          "abcdef01-1234-7000-8000-000000000001",
          "fresh",
        ],
        editMessageReplyMarkup: vi.fn().mockResolvedValue({}),
        answerCallbackQuery: vi.fn().mockResolvedValue({}),
      };
      await callbackHandler(ctx);

      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: "Already resolved",
      });
    });
  });
});
