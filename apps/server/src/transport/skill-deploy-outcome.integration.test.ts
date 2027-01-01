/**
 * A register's outcome on the dev server, from the coding auto-register's run
 * to the chats: a deploy through `skill-deploy-outcome`, a rejection from the
 * auto-register's own activity. Real adapters over a Bot API answered here;
 * the register, the deploy's row and the task's are fakes, and the branch is
 * fetched from a real git repo. The skill's name, facts and errors must stay
 * out of both runs' histories.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { WorkflowFailedError } from "@temporalio/client";
import { Bot } from "grammy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { autoRegisterSkill } from "../agent/coding/auto-register-skill.js";
import { codingLeafFunctions } from "../agent/coding/leaf-functions.js";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { AgentStore } from "../agent/store/index.js";
import { createLogger } from "../logger.js";
import type { DeployOutcome } from "../skills/deploy/load-deploy-outcome.js";
import { SKILLS_CODING_REPO_NAME } from "../skills/repo.js";
import type { RegisterResult, SkillRunner } from "../skills/runner.js";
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
  mockSecretsStore,
  mockTransport,
  mockTransportStore,
} from "../test/factories.js";
import { fakeNoticeStore } from "../test/notice-store.js";
import { makePopulatedBareRepo } from "../test/skills-bare-repo.js";
import {
  deployFactsFixture,
  liveRegisterResult,
  pendingRegisterResult,
} from "../test/skills-fixtures.js";
import { captureLogLines } from "../test/telegram/harness.js";
import { setup as setupDirect } from "./adapters/direct.js";
import { TelegramAdapter } from "./adapters/telegram/adapter.js";
import { WebUiAdapter } from "./adapters/web/index.js";
import { WebStreamRegistry } from "./adapters/web/stream-registry.js";
import { createChannelActions } from "./channel-actions.js";
import { postSkillRejection } from "./post-skill-rejection.js";
import {
  createSkillDeployOutcomeActivities,
  skillDeployOutcomeFunction,
} from "./skill-deploy-outcome.js";

const execFileP = promisify(execFile);

/** Whatever a skill's author wrote carries this. */
const PLANTED = "PLANTED";
const NAME = "PLANTED-NAME";
const FACTS = deployFactsFixture({
  description: "PLANTED-DESCRIPTION",
  hosts: ["PLANTED-HOST.example.com"],
  secrets: [{ name: "PLANTED-SECRET", boundTo: "https://api.example.com/*" }],
  dependencies: ["PLANTED-DEPENDENCY==1.0"],
});
const ERROR = "schema: PLANTED-ERROR";
const BRANCH = "cogmo/abc12345";
/** A chat whose sends Telegram refuses. */
const BLOCKED_CHAT = 43;

const sent: Array<{ chatId: number; text: string; buttons: string[] }> = [];
const workerLines: string[] = [];
const outcomes = new Map<string, DeployOutcome>();
const postAttempts: string[] = [];
const register = vi.fn<SkillRunner["register"]>();

let flow: FlowHarness;
let root: string;

const SendSchema = z.object({
  chat_id: z.number(),
  text: z.string(),
  reply_markup: z
    .object({ inline_keyboard: z.array(z.array(z.object({ callback_data: z.string() }))) })
    .optional(),
});

/** The Telegram adapter over a bot whose API calls are answered here. */
function telegramAdapter(): TelegramAdapter {
  const bot = new Bot("fake");
  bot.api.config.use(async (_prev, method, payload) => {
    if (method !== "sendMessage") throw new Error(`unexpected ${method}`);
    const { chat_id: chatId, text, reply_markup } = SendSchema.parse(payload);
    if (chatId === BLOCKED_CHAT) {
      return { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" };
    }
    const buttons = (reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
    sent.push({ chatId, text, buttons });
    // The one method answered above returns a message, which nothing here reads.
    return { ok: true, result: { message_id: 1 } as never };
  });
  return new TelegramAdapter(bot, mockAttachmentStore(), null);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "skill-deploy-outcome-"));
  const upstream = await makePopulatedBareRepo(root, "upstream");
  const skillsRepo = await makePopulatedBareRepo(root, "local");
  await execFileP("git", ["-C", upstream.path, "branch", BRANCH, "main"]);

  const direct = await setupDirect({
    channelId: "direct",
    credentials: {},
    transport: mockTransport(),
    attachments: mockAttachmentStore(),
    boundary: { promptTimeoutMs: 30_000, minUserTurns: 3 },
    linkPreviewsOff: async () => false,
  });
  const channels = {
    runInTx: fakeRunInTx,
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
    channelActions: createChannelActions(
      new Map([
        ["tg", { adapter: telegramAdapter() }],
        ["web", { adapter: new WebUiAdapter(new WebStreamRegistry(), async () => null) }],
        ["direct", { adapter: direct.adapter }],
      ]),
    ),
  };
  const { postSkillDeployOutcome } = createSkillDeployOutcomeActivities({
    ...channels,
    skillRunner: {
      loadDeployOutcome: async (deployId) => {
        const outcome = outcomes.get(deployId);
        if (outcome === undefined) throw new Error(`no row for ${PLANTED}`);
        return outcome;
      },
    },
  });

  const store = mock<CodingStore>();
  store.getTask.mockImplementation(async (_tx, id) =>
    codingTaskRow({
      id,
      conversationId: "conv-1",
      worktreeAssignment: { type: "host-path", branch: BRANCH, worktreePath: "/w" },
    }),
  );
  store.getRepoById.mockResolvedValue(
    codingRepoRow({ name: SKILLS_CODING_REPO_NAME, remoteUrl: upstream.path }),
  );
  const agentStore = mock<AgentStore>();
  const skillRunner = mock<SkillRunner>();
  skillRunner.register.mockImplementation(register);
  const identity = { pat: "p", sshPrivateKey: "k", sshPublicKey: "k", login: "bot", id: "1" };

  const workerLogger = createLogger({ write: (line: string) => workerLines.push(line) });
  workerLogger.level = "info";
  flow = await startFlowHarness([skillDeployOutcomeFunction, ...codingLeafFunctions()], FLOW_CAPS, {
    activities: {
      postSkillDeployOutcome: (deploy: Parameters<typeof postSkillDeployOutcome>[0]) => {
        postAttempts.push(deploy.deployId);
        return postSkillDeployOutcome(deploy);
      },
      autoRegisterSkill: (args: { taskId: string }) =>
        autoRegisterSkill(
          {
            runInTx: fakeRunInTx,
            store,
            agentStore,
            secretsStore: mockSecretsStore({
              getSecret: vi.fn().mockResolvedValue(JSON.stringify(identity)),
            }),
            skillRunner,
            publisher: createPublisher({ dispatcher: flow.dispatcher }),
            postRejection: (rejection) =>
              postSkillRejection({ ...channels, agentStore: fakeNoticeStore() }, rejection),
            skillsRepoPath: skillsRepo.path,
          },
          args,
        ),
    },
    logger: workerLogger,
  });
  agentStore.getConversation.mockResolvedValue(mock());
});

afterEach(() => {
  vi.restoreAllMocks();
  sent.length = 0;
});

afterAll(async () => {
  await flow?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const run = (workflowId: string) => flow.temporal.client.workflow.getHandle(workflowId);

/** Open a task's skills PR, whose register ends as `result`, and return its auto-register run. */
async function openPr(result: () => Promise<RegisterResult>) {
  register.mockImplementation(result);
  const taskId = randomUUID();
  const emitted = await flow.dispatcher.emit([
    {
      name: "coding/task/pr-opened",
      id: `pr-opened-${taskId}`,
      data: { taskId, prUrl: "https://github.com/owner/example/pull/7", prNumber: 7 },
    },
  ]);
  emitted._unsafeUnwrap();
  return { taskId, autoRegister: run(`coding-auto-register-skill:${taskId}`) };
}

async function historyOf(workflowId: string): Promise<string> {
  return readableHistory(await run(workflowId).fetchHistory());
}

const outcomeRun = (deployId: string) =>
  run(`skill-deploy-outcome:skill-deploy-outcome-${deployId}`);

const performed = (outcome: "posted" | "post_failed") => ({
  kind: "performed",
  action: "post_skill_deploy_outcome",
  outcome,
});

describe("skillDeployOutcomeWorkflow", () => {
  it("posts a registered deploy once to every chat, keeping its content out of both histories", async () => {
    const lines = captureLogLines();
    const result = pendingRegisterResult({ deployId: randomUUID(), name: NAME, facts: FACTS });
    const { status, skillId, deployId, riskTier, gitSha } = result;
    outcomes.set(deployId, {
      status,
      skillId,
      deployId,
      skillName: NAME,
      riskTier,
      gitSha,
      facts: FACTS,
    });

    const { autoRegister } = await openPr(async () => result);

    expect(await autoRegister.result()).toEqual({ kind: "registered", status, skillId, deployId });
    expect(await outcomeRun(deployId).result()).toEqual([
      { channelId: "tg", result: performed("posted") },
      { channelId: "web", result: { kind: "unsupported" } },
      { channelId: "tg", result: performed("post_failed") },
      { channelId: "direct", result: { kind: "unsupported" } },
      { channelId: "stopped", result: { kind: "no_channel" } },
      { channelId: "tg", result: performed("posted") },
    ]);
    const buttons = [`skill:${deployId}:approve`, `skill:${deployId}:deny`];
    expect(sent.map(({ chatId }) => chatId)).toEqual([42, 45]);
    for (const { text, buttons: keyboard } of sent) {
      expect(text).toContain(`awaiting approval: ${NAME}\nPLANTED-DESCRIPTION`);
      expect(keyboard).toEqual(buttons);
    }

    // The event sent again lands on the closed run.
    (
      await flow.dispatcher.emit([
        {
          name: "skills/deploy/outcome",
          id: `skill-deploy-outcome-${deployId}`,
          data: { conversationId: "conv-1", deployId },
        },
      ])
    )._unsafeUnwrap();
    expect(postAttempts.filter((id) => id === deployId)).toHaveLength(1);

    const histories = [
      await historyOf(autoRegister.workflowId),
      await historyOf(outcomeRun(deployId).workflowId),
    ];
    for (const history of histories) {
      expect(history).toContain(deployId);
      expect(history).not.toContain(PLANTED);
    }
    const poster = lines.filter((line) => line.includes("failed to post a skill deploy outcome"));
    expect(poster).toHaveLength(1);
    expect(poster.join("")).not.toContain(PLANTED);
    expect(workerLines.join("")).toContain("postSkillDeployOutcome");
    expect(workerLines.join("")).not.toContain(PLANTED);
    await recordHistory(flow, "skill-deploy-outcome", outcomeRun(deployId).workflowId, null);
  });

  it("tries a post that throws once, keeping the error's text out of history", async () => {
    const deployId = randomUUID();

    await openPr(async () => liveRegisterResult({ deployId }));

    await vi.waitFor(() => expect(postAttempts).toContain(deployId), { timeout: 10_000 });
    await expect(outcomeRun(deployId).result()).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(postAttempts.filter((id) => id === deployId)).toHaveLength(1);
    expect(await historyOf(outcomeRun(deployId).workflowId)).not.toContain(PLANTED);
  });
});

describe("autoRegisterSkillWorkflow", () => {
  it("posts a rejection's errors to every chat, and keeps them out of its history", async () => {
    const { autoRegister } = await openPr(async () => ({
      name: NAME,
      riskTier: "notify",
      status: "rejected",
      gitSha: "abc1234",
      errors: [ERROR],
    }));

    expect(await autoRegister.result()).toEqual({
      kind: "registered",
      status: "rejected",
      skillId: null,
      deployId: null,
    });
    const text = `❌ Skill register rejected: ${NAME}\n${ERROR}`;
    expect(sent).toEqual([
      { chatId: 42, text, buttons: [] },
      { chatId: 45, text, buttons: [] },
    ]);
    expect(await historyOf(autoRegister.workflowId)).not.toContain(PLANTED);
    expect(workerLines.join("")).not.toContain(PLANTED);
  });

  it("keeps the text of a register that throws out of its history", async () => {
    const { autoRegister } = await openPr(async () => {
      throw new Error(`git show skills/${NAME}/SKILL.md failed: ${ERROR}`);
    });

    await expect(autoRegister.result()).rejects.toBeInstanceOf(WorkflowFailedError);
    expect(register).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
    expect(await historyOf(autoRegister.workflowId)).not.toContain(PLANTED);
    expect(workerLines.join("")).not.toContain(PLANTED);
  });
});
