/**
 * `coding-failure-notice` on the dev server, from the announcer through the
 * publisher to the channels: one run per task however often it is announced,
 * tried once, with real Telegram, web and Direct adapters over a stubbed Bot
 * API. What the task's row says reaches the chat, and no history or log line.
 */

import { randomUUID } from "node:crypto";
import { Bot } from "grammy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { announceTaskFailure } from "../agent/coding/announce-task-failure.js";
import type { CodingStore } from "../agent/coding/store/index.js";
import { createLogger } from "../logger.js";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import { createPublisher } from "../temporal/publisher.js";
import {
  type FlowHarness,
  readableHistory,
  recordHistory,
  startFlowHarness,
} from "../temporal/test/harness.js";
import { codingRepoRow, codingTaskRow } from "../test/coding-fixtures.js";
import {
  fakeRunInTx,
  mockAttachmentStore,
  mockTransport,
  mockTransportStore,
} from "../test/factories.js";
import { fakeNoticeStore } from "../test/notice-store.js";
import { captureLogLines } from "../test/telegram/harness.js";
import { setup as setupDirect } from "./adapters/direct.js";
import { TelegramAdapter } from "./adapters/telegram/adapter.js";
import { WebUiAdapter } from "./adapters/web/index.js";
import { WebStreamRegistry } from "./adapters/web/stream-registry.js";
import { createChannelActions } from "./channel-actions.js";
import {
  codingFailureNoticeFunction,
  createCodingFailureNoticeActivities,
} from "./coding-failure-notice.js";

const DETAIL = "ruff: PLANTED-DETAIL";
const BRANCH = "cogmo/planted-branch";
/** A chat whose sends Telegram refuses. */
const BLOCKED_CHAT = 43;

const sent: Array<{ chatId: number; text: string }> = [];
const workerLines: string[] = [];
/** Tasks with no row when the notice is posted. */
const missing = new Set<string>();
const postAttempts: string[] = [];

const codingStore = mock<CodingStore>();
codingStore.getRepoById.mockResolvedValue(codingRepoRow({ name: "skills" }));

let flow: FlowHarness;

function taskRow(taskId: string) {
  return codingTaskRow({
    id: taskId,
    conversationId: "conv-1",
    status: "failed",
    failureDetail: DETAIL,
    worktreeAssignment: { type: "host-path", branch: BRANCH, worktreePath: "/w" },
    publishedCommit: { commitSha: "a".repeat(40), treeSha: "b".repeat(40) },
  });
}

/** The Telegram adapter over a bot whose API calls are answered here. */
function telegramAdapter(): TelegramAdapter {
  const bot = new Bot("fake");
  bot.api.config.use(async (_prev, method, payload) => {
    if (method !== "sendMessage") throw new Error(`unexpected ${method}`);
    const { chat_id: chatId, text } = z
      .object({ chat_id: z.number(), text: z.string() })
      .parse(payload);
    if (chatId === BLOCKED_CHAT) {
      return { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" };
    }
    sent.push({ chatId, text });
    // The one method answered above returns a message, which nothing here reads.
    return { ok: true, result: { message_id: 1 } as never };
  });
  return new TelegramAdapter(bot, mockAttachmentStore(), null);
}

beforeAll(async () => {
  const direct = await setupDirect({
    channelId: "direct",
    credentials: {},
    transport: mockTransport(),
    attachments: mockAttachmentStore(),
    boundary: { promptTimeoutMs: 30_000, minUserTurns: 3 },
    linkPreviewsOff: async () => false,
  });
  const { postCodingFailureNotice } = createCodingFailureNoticeActivities({
    runInTx: fakeRunInTx,
    agentStore: fakeNoticeStore(),
    transportStore: mockTransportStore({
      getActiveSessionsForConversation: vi.fn().mockResolvedValue([
        { channelId: "tg", platformAddress: "42" },
        { channelId: "web", platformAddress: "tab-1" },
        { channelId: "tg", platformAddress: String(BLOCKED_CHAT) },
        { channelId: "direct", platformAddress: "client-1" },
        { channelId: "stopped", platformAddress: "44" },
        { channelId: "tg", platformAddress: "45" },
      ]),
    }),
    codingStore: {
      getTask: async (_tx, taskId) => (missing.has(taskId) ? undefined : taskRow(taskId)),
      getRepoById: async () => codingRepoRow({ name: "skills" }),
    },
    channelActions: createChannelActions(
      new Map([
        ["tg", { adapter: telegramAdapter() }],
        ["web", { adapter: new WebUiAdapter(new WebStreamRegistry(), async () => null) }],
        ["direct", { adapter: direct.adapter }],
      ]),
    ),
  });
  const workerLogger = createLogger({ write: (line: string) => workerLines.push(line) });
  workerLogger.level = "info";
  flow = await startFlowHarness([codingFailureNoticeFunction], FLOW_CAPS, {
    activities: {
      postCodingFailureNotice: (notice: Parameters<typeof postCodingFailureNotice>[0]) => {
        postAttempts.push(notice.taskId);
        return postCodingFailureNotice(notice);
      },
    },
    logger: workerLogger,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await flow?.close();
});

/** The announcer's activity, sending through the publisher. */
function announce(taskId: string) {
  codingStore.getTask.mockResolvedValue(taskRow(taskId));
  return announceTaskFailure(
    {
      runInTx: fakeRunInTx,
      store: codingStore,
      agentStore: fakeNoticeStore(),
      publisher: createPublisher({ dispatcher: flow.dispatcher }),
    },
    { taskId, reason: "presubmit_refused" },
  );
}

const runOf = (taskId: string) =>
  flow.temporal.client.workflow.getHandle(`coding-failure-notice:failure-notice-${taskId}`);

const performed = (outcome: "posted" | "post_failed") => ({
  kind: "performed",
  action: "post_coding_failure",
  outcome,
});

describe("codingFailureNoticeWorkflow", () => {
  it("posts an announced failure once to every chat, keeping its content out of history and logs", async () => {
    const lines = captureLogLines();
    const taskId = randomUUID();

    expect(await announce(taskId)).toEqual({ kind: "announced" });
    // The announcer re-run after a lost result lands on the same run.
    expect(await announce(taskId)).toEqual({ kind: "announced" });

    expect(await runOf(taskId).result()).toEqual([
      { channelId: "tg", result: performed("posted") },
      { channelId: "web", result: { kind: "unsupported" } },
      { channelId: "tg", result: performed("post_failed") },
      { channelId: "direct", result: { kind: "unsupported" } },
      { channelId: "stopped", result: { kind: "no_channel" } },
      { channelId: "tg", result: performed("posted") },
    ]);
    const text = `❌ The pre-submit refused the skill: ${DETAIL}\nBranch: ${BRANCH}`;
    expect(sent).toEqual([
      { chatId: 42, text },
      { chatId: 45, text },
    ]);
    expect(postAttempts.filter((id) => id === taskId)).toHaveLength(1);

    const history = readableHistory(await runOf(taskId).fetchHistory());
    const logged = [...lines, ...workerLines].join("");
    expect(history).toContain(taskId);
    expect(lines.join("")).toContain("failed to post a coding task's failure notice");
    expect(workerLines.join("")).toContain("postCodingFailureNotice");
    for (const planted of ["PLANTED-DETAIL", "planted-branch"]) {
      expect(history).not.toContain(planted);
      expect(logged).not.toContain(planted);
    }
    await recordHistory(flow, "coding-failure-notice", runOf(taskId).workflowId, null);
  });

  it("posts after an attempt that threw before it placed the notice", async () => {
    const taskId = randomUUID();
    missing.add(taskId);

    await announce(taskId);
    await vi.waitFor(() => expect(postAttempts).toContain(taskId), { timeout: 10_000 });
    missing.delete(taskId);

    const posts = await runOf(taskId).result();
    expect(posts).toContainEqual({ channelId: "tg", result: performed("posted") });
  });
});
