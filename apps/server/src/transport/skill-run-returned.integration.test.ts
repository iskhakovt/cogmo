/// <reference path="../../test/vitest.d.ts" />

/**
 * `skill-run-returned` on the dev server over the file's database: one send per
 * scheduled run however often its event arrives or its activity runs again,
 * and a record of one that could never be placed. The result reaches the chat,
 * and no history or log line.
 */

import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import { createLogger } from "../logger.js";
import type { LoadedRunResult } from "../skills/invoke/load-run-result.js";
import { DrizzleSkillRunMessageStore } from "../skills/store/run-messages.js";
import { buildSkillRunReturnedEvent } from "../temporal/events.js";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  readableHistory,
  recordHistory,
  startFlowHarness,
} from "../temporal/test/harness.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import { seedReturnedRun } from "../test/skill-run-fixtures.js";
import { someoneThere } from "../test/someone-there.js";
import { captureLogLines } from "../test/telegram/harness.js";
import {
  createSkillRunReturnedActivities,
  type SkillRunReturnedActivities,
  skillRunReturnedFunction,
} from "./skill-run-returned.js";
import { DrizzleTransportStore } from "./store/index.js";
import type { ChannelAction } from "./types.js";

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();
const runMessages = new DrizzleSkillRunMessageStore();

const posts: ChannelAction[] = [];
const workerLines: string[] = [];
/** What each run returned; one with no entry can't be read. */
const results = new Map<string, LoadedRunResult>();
/** Runs whose first delivery loses its result once it is done. */
const loseResult = new Set<string>();
const deliveries: string[] = [];

let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
let flow: FlowHarness;

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 4 });
  runInTx = transactor(drizzle(sql, { schema }));
  const activities = createSkillRunReturnedActivities({
    runInTx,
    agentStore,
    transportStore,
    runMessages,
    skillRunner: {
      loadRunResult: async (runId) => {
        const result = results.get(runId);
        if (result === undefined) throw new Error("the result PLANTED-FAULT does not read");
        return result;
      },
    },
    channelActions: {
      perform: async (_channel, action) => {
        posts.push(action);
        // The generic port, over one kind of action.
        return { kind: "performed", action: action.kind, outcome: "posted" } as never;
      },
    },
    isSomeoneThere: someoneThere(() => false),
    idleTimeoutMs: 5 * 60_000,
    clock: () => new Date(),
  });
  const deliverSkillResult: SkillRunReturnedActivities["deliverSkillResult"] = async (args) => {
    deliveries.push(args.runId);
    const verdict = await activities.deliverSkillResult(args);
    if (loseResult.delete(args.runId)) throw new Error("the worker died (test fault)");
    return verdict;
  };
  const workerLogger = createLogger({ write: (line: string) => workerLines.push(line) });
  workerLogger.level = "info";
  flow = await startFlowHarness([skillRunReturnedFunction], FLOW_CAPS, {
    activities: { ...activities, deliverSkillResult },
    logger: workerLogger,
  });
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

/** A finished scheduled run whose user has a chat on its profile. */
async function returnedRun(): Promise<{ runId: string; skillId: string; result: LoadedRunResult }> {
  const tag = randomBytes(4).toString("hex");
  const userId = fileDefaultUserId();
  const profileId = await runInTx(async (tx) => {
    const { id } = await agentStore
      .createProfile(tx, {
        userId,
        name: `returned-${tag}`,
        basePrompt: "",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const channel = await transportStore.createChannel(tx, {
      type: `it-returned-${tag}`,
      credentials: {},
      identityMode: "fixed",
    });
    const conversation = await agentStore.createConversation(tx, {
      userId,
      profileId: id,
      isPrivate: true,
    });
    await transportStore.swapSession(tx, channel.id, `addr-${tag}`, {
      conversationId: conversation.id,
      receive: "routed",
    });
    return id;
  });
  const text = `PLANTED-RESULT ${tag}`;
  const skillName = `planted-skill-${tag}`;
  const run = await seedReturnedRun(runInTx, { userId, profileId, output: text, name: skillName });
  return { ...run, result: { skillName, userId, profileId, text } };
}

const runOf = (runId: string) =>
  flow.temporal.client.workflow.getHandle(`skill-run-returned:skill-run-returned-${runId}`);

const postsOf = (text: string) =>
  posts.filter((post) => post.kind === "post_skill_result" && post.text.includes(text));

describe("skillRunReturnedWorkflow", () => {
  it("sends a result once over a repeated event and a lost activity result, keeping it out of history and logs", async () => {
    const lines = captureLogLines();
    const { runId, skillId, result } = await returnedRun();
    results.set(runId, result);
    loseResult.add(runId);

    const event = buildSkillRunReturnedEvent({ skillId, runId });
    expectOk(await flow.dispatcher.emit([event]));
    expectOk(await flow.dispatcher.emit([event]));

    expect(await runOf(runId).result()).toEqual({ status: "sent", reason: null });
    expect(deliveries.filter((id) => id === runId)).toHaveLength(2);
    expect(postsOf(result.text)).toHaveLength(1);
    const row = await runInTx((tx) => runMessages.findByRun(tx, runId));
    expect(row).toMatchObject({ status: "sent", text: result.text });

    const history = readableHistory(await runOf(runId).fetchHistory());
    expect(history).toContain(runId);
    expect(workerLines.join("")).toContain("deliverSkillResult");
    for (const planted of ["PLANTED-RESULT", "planted-skill"]) {
      expect(history).not.toContain(planted);
      expect([...lines, ...workerLines].join("")).not.toContain(planted);
    }
    await recordHistory(flow, "skill-run-returned", runOf(runId).workflowId, null);
  });

  it("records a result no attempt could place, and sends nothing", async () => {
    const { runId, skillId, result } = await returnedRun();

    expectOk(await flow.dispatcher.emit([buildSkillRunReturnedEvent({ skillId, runId })]));

    expect(await runOf(runId).result()).toEqual({ status: "skipped", reason: "not_placed" });
    expect(deliveries.filter((id) => id === runId)).toHaveLength(5);
    expect(postsOf(result.text)).toEqual([]);
    const row = await runInTx((tx) => runMessages.findByRun(tx, runId));
    expect(expectDefined(row, "the run's message")).toMatchObject({ text: null });
    expect(readableHistory(await runOf(runId).fetchHistory())).not.toContain("PLANTED-FAULT");
    await recordHistory(flow, "skill-run-returned-unplaced", runOf(runId).workflowId, null);
  });
});
