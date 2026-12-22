import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../../../agent/coding/store/index.js";
import type { CodingStreamingRegistry } from "../../../agent/coding/streaming-registry.js";
import {
  type CodingTaskFailureNoticeData,
  codingTaskFailureNotice,
  type SkillsDeployOutcomeData,
  skillsDeployOutcome,
} from "../../../inngest/events.js";
import { expectDefined } from "../../../test/assertions.js";
import { codingTaskRow } from "../../../test/coding-fixtures.js";
import {
  fakeRunInTx,
  mockAttachmentStore,
  mockInngest,
  mockTransport,
  mockTransportStore,
} from "../../../test/factories.js";
import { mockBotApi, resetGrammyMock } from "../../../test/telegram/grammy-mock.js";
import { setup } from "./index.js";

vi.mock("grammy", async () => (await import("../../../test/telegram/grammy-mock.js")).grammyModule);

describe("telegramFunctions", () => {
  beforeEach(() => {
    resetGrammyMock();
  });

  describe("skill deploy outcome", () => {
    function setupWith(wired: { skillsDeploy: boolean; codingProgress: boolean }) {
      const inngest = mockInngest();
      const transportStore = mockTransportStore({
        getActiveSessionsForConversation: vi
          .fn()
          .mockResolvedValue([
            { id: "s-1", channelId: "tg-ch", platformAddress: "42", conversationId: "conv-1" },
          ]),
      });
      const codingStore = mock<CodingStore>();
      codingStore.getTask.mockResolvedValue(
        codingTaskRow({
          failureDetail: "ruff: E501",
          worktreeAssignment: { type: "host-path", branch: "cogmo/abc12345", worktreePath: "/w" },
        }),
      );
      const ready = setup({
        channelId: "tg-ch",
        credentials: { token: "fake" },
        transport: mockTransport(),
        attachments: mockAttachmentStore(),
        inngest,
        boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
        ...(wired.skillsDeploy && { skillsDeploy: { runInTx: fakeRunInTx, transportStore } }),
        ...(wired.codingProgress && {
          codingProgress: {
            runInTx: fakeRunInTx,
            codingStore,
            streamingRegistry: mock<CodingStreamingRegistry>(),
          },
        }),
      });
      return { inngest, ready };
    }

    it("posts the outcome to this channel's session through bot.api.sendMessage", async () => {
      const { inngest, ready } = setupWith({ skillsDeploy: true, codingProgress: true });
      await ready;

      const registration = vi
        .mocked(inngest.createFunction)
        .mock.calls.find(
          (call) => (call[0] as { id?: string }).id === "telegram-skills-deploy-outcome-tg-ch",
        );
      const [opts, handler] = expectDefined(registration) as [
        { triggers: unknown[]; retries: number },
        (ctx: { event: { data: SkillsDeployOutcomeData } }) => Promise<unknown>,
      ];
      expect(opts.triggers).toEqual([skillsDeployOutcome]);
      expect(opts.retries).toBe(0);

      const result = await handler({
        event: {
          data: {
            outcome: "rejected",
            conversationId: "conv-1",
            skillName: "echo",
            gitSha: "abc1234",
            errors: ["bad"],
          },
        },
      });

      expect(result).toEqual({ posted: true });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        "❌ Skill register rejected: echo\nbad",
        {},
      );
    });

    it("posts a coding task's failure notice to the same session through bot.api.sendMessage", async () => {
      const { inngest, ready } = setupWith({ skillsDeploy: true, codingProgress: true });
      await ready;

      const registration = vi
        .mocked(inngest.createFunction)
        .mock.calls.find(
          (call) => (call[0] as { id?: string }).id === "telegram-coding-failure-notice-tg-ch",
        );
      const [opts, handler] = expectDefined(registration) as [
        { triggers: unknown[]; retries: number },
        (ctx: { event: { data: CodingTaskFailureNoticeData } }) => Promise<unknown>,
      ];
      expect(opts.triggers).toEqual([codingTaskFailureNotice]);
      expect(opts.retries).toBe(0);

      const result = await handler({
        event: {
          data: {
            conversationId: "conv-1",
            taskId: "task-1",
            reason: "presubmit_refused",
          },
        },
      });

      expect(result).toEqual({ posted: true });
      expect(mockBotApi.sendMessage).toHaveBeenCalledWith(
        42,
        "❌ The pre-submit refused the skill: ruff: E501\nBranch: cogmo/abc12345",
      );
    });

    it("registers no outcome or failure-notice listener when skills are not wired", async () => {
      const { inngest, ready } = setupWith({ skillsDeploy: false, codingProgress: true });
      await ready;

      const ids = vi.mocked(inngest.createFunction).mock.calls.map((call) => call[0]);
      expect(ids).not.toContainEqual(
        expect.objectContaining({ id: "telegram-skills-deploy-outcome-tg-ch" }),
      );
      expect(ids).not.toContainEqual(
        expect.objectContaining({ id: "telegram-coding-failure-notice-tg-ch" }),
      );
    });

    it("registers the outcome listener alone when coding is not wired", async () => {
      const { inngest, ready } = setupWith({ skillsDeploy: true, codingProgress: false });
      await ready;

      const ids = vi.mocked(inngest.createFunction).mock.calls.map((call) => call[0]);
      expect(ids).toContainEqual(
        expect.objectContaining({ id: "telegram-skills-deploy-outcome-tg-ch" }),
      );
      expect(ids).not.toContainEqual(
        expect.objectContaining({ id: "telegram-coding-failure-notice-tg-ch" }),
      );
    });
  });
});
