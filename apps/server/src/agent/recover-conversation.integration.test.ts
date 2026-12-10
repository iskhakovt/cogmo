/**
 * `recover-conversation` and `cooldown-lapse-wake` on the dev server: the
 * keyed write's outcomes and what each emits, the lapse wake's trigger at a
 * streak's first failure, its checks, its one run per arming write, and its
 * failure report. The activities are fakes scripted per run and per write
 * key, except for runs the keyed write serves from the file's database; what
 * the workflows publish reaches the harness's Inngest side, and the
 * lapse-armed trigger also reaches the dispatcher, as in production.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import { buildConversationErroredEvent } from "../inngest/events.js";
import type { ActivityOutcome } from "../temporal/activity.js";
import { defineFunction } from "../temporal/flow/define.js";
import { FLOW_CAPS, flowWorkflowId } from "../temporal/flow/dispatcher.js";
import {
  begun,
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../temporal/test/harness.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { fileDatabaseUrl, fileDefaultUserId } from "../test/integration-file.js";
import type { CooldownLapse } from "./conversation/check-cooldown-lapse.js";
import {
  COOLDOWN_LAPSE_CAPS,
  cooldownEnteredEventId,
  cooldownLapseArmedEventId,
  cooldownLapseWakeEventId,
} from "./cooldown.js";
import {
  type CooldownLapseWakeActivities,
  cooldownLapseWakeFunction,
} from "./cooldown-lapse-wake.js";
import { cooldownLapseStateQuery } from "./cooldown-lapse-wake.workflow.js";
import {
  type CooldownWrite,
  createRecoverConversationActivities,
  type RecoverConversationActivities,
  recoverConversationFunction,
  type WriteConversationCooldownArgs,
} from "./recover-conversation.js";
import { DrizzleAgentStore } from "./store/index.js";
import { conversations } from "./store/schema.js";

let flow: FlowHarness;
let sql: ReturnType<typeof postgres>;
let runInTx: Transactor;
const agentStore = new DrizzleAgentStore();

/** What each failed run's keyed write returns, by run id. */
const writes = new Map<
  string,
  ActivityOutcome<CooldownWrite, { kind: "conversation_not_found" }>
>();
/**
 * Runs whose keyed write runs against the file's database, and whose first
 * attempt fails after its transaction commits, as a worker lost before it
 * reports the result.
 */
const committedThenLost = new Set<string>();
const writeCalls: WriteConversationCooldownArgs[] = [];
/** What each write key's checks return, in order; the last repeats. A `throw` fails the attempt. */
const checks = new Map<string, Array<CooldownLapse | "throw">>();
const checkCalls: string[] = [];

const activities: RecoverConversationActivities & CooldownLapseWakeActivities = {
  writeConversationCooldown: async (args) => {
    writeCalls.push(args);
    if (committedThenLost.has(args.runId)) {
      const { writeConversationCooldown } = createRecoverConversationActivities({
        runInTx,
        agentStore,
      });
      const written = await writeConversationCooldown(args);
      if (writeCalls.filter((call) => call.runId === args.runId).length === 1) {
        throw new Error("worker lost after the commit");
      }
      return written;
    }
    return expectDefined(writes.get(args.runId), `${args.runId}'s write`);
  },
  checkCooldownLapse: async ({ writeKey }) => {
    checkCalls.push(writeKey);
    const script = expectDefined(checks.get(writeKey), `${writeKey}'s checks`);
    const next = expectDefined(script.length > 1 ? script.shift() : script[0], "a check");
    if (next === "throw") throw new Error("connection terminated");
    return next;
  },
};

beforeAll(async () => {
  sql = postgres(fileDatabaseUrl(), { max: 2 });
  runInTx = transactor(drizzle(sql, { schema }));
  flow = await startFlowHarness(
    [
      recoverConversationFunction,
      cooldownLapseWakeFunction,
      defineFunction({
        id: "on-failure",
        trigger: "flow/function.failed",
        workflowType: "testHandlerWorkflow",
      }),
    ],
    FLOW_CAPS,
    { activities: { ...activities } },
  );
});

afterAll(async () => {
  await flow?.close();
  await sql?.end();
});

/** A conversation in the file's database. */
async function seedConversation(): Promise<string> {
  return runInTx(async (tx) => {
    const profile = await agentStore
      .createProfile(tx, {
        userId: fileDefaultUserId(),
        name: `recover-${randomBytes(4).toString("hex")}`,
        basePrompt: "be helpful",
        model: "claude-test",
        toolSet: [],
      })
      .then(expectOk);
    const conversation = await agentStore.createConversation(tx, {
      userId: fileDefaultUserId(),
      profileId: profile.id,
      isPrivate: true,
    });
    return conversation.id;
  });
}

function armed(runId: string, epoch: string, consecutiveFailures: number): CooldownWrite {
  return {
    kind: "armed",
    failedTurn: true,
    causeClass: "B",
    state: {
      lastErroredAt: epoch,
      cooldownSeconds: 1,
      consecutiveFailures,
      writeKey: `errored-${runId}`,
    },
  };
}

/** A distinct epoch per call, so no two tests share a lapse wake. */
function newEpoch(): string {
  return new Date(Date.now() + Math.floor(Math.random() * 1e9)).toISOString();
}

/** Report a failed run as `onFailure` does; resolves to its run's workflow id. */
async function report(conversationId: string, runId: string): Promise<string> {
  const event = buildConversationErroredEvent({
    conversationId,
    runId,
    triggerInboundId: null,
    errorClass: "NonRetriableError",
    causeClass: "BadRequestError",
  });
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  return flowWorkflowId(recoverConversationFunction.id, event.id);
}

async function armLapse(
  conversationId: string,
  writeKey: string,
  cooldownSeconds: number,
  caps: { maxChecks: number; minRecheckMs: number },
) {
  const id = cooldownLapseArmedEventId(writeKey);
  const emitted = await flow.dispatcher.emit([
    {
      name: "conversation/cooldown/lapse-armed",
      id,
      data: { conversationId, writeKey, cooldownSeconds, ...caps },
    },
  ]);
  expect(emitted.isOk()).toBe(true);
  return flowWorkflowId(cooldownLapseWakeFunction.id, id);
}

async function statusOf(workflowId: string): Promise<string | null> {
  try {
    return (await flow.temporal.client.workflow.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

async function resultOf(workflowId: string): Promise<unknown> {
  await until(async () => (await statusOf(workflowId)) !== null, 15_000);
  return flow.temporal.client.workflow.getHandle(workflowId).result();
}

const sentIds = () => flow.inngestSent.map((event) => event.id);

describe("recover-conversation", () => {
  it("arms a streak's first cooldown, emits the lapse trigger, and the lapse wake wakes the conversation", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const writeKey = `errored-${runId}`;
    writes.set(runId, { ok: true, value: armed(runId, newEpoch(), 1) });
    checks.set(writeKey, [{ kind: "wait", remainingMs: 200 }, { kind: "lapsed" }]);

    const recoverId = await report(conversationId, runId);

    expect(await resultOf(recoverId)).toEqual({
      status: "cooldown_armed",
      cooldownSeconds: 1,
      consecutiveFailures: 1,
    });
    expect(writeCalls.filter((call) => call.runId === runId)).toEqual([
      { conversationId, runId, writeKey, errorClass: "NonRetriableError" },
    ]);
    const wakeId = flowWorkflowId(
      cooldownLapseWakeFunction.id,
      cooldownLapseArmedEventId(writeKey),
    );
    expect(await resultOf(wakeId)).toEqual({ kind: "woken", checks: 2 });
    expect(checkCalls.filter((call) => call === writeKey)).toHaveLength(2);
    expect(sentIds()).toEqual(
      expect.arrayContaining([
        cooldownEnteredEventId(runId),
        cooldownLapseArmedEventId(writeKey),
        cooldownLapseWakeEventId(writeKey),
      ]),
    );
    expect(
      flow.inngestSent.find((event) => event.id === cooldownLapseWakeEventId(writeKey)),
    ).toMatchObject({
      name: "inbound/ready",
      data: { conversationId, triggerInboundId: null, origin: "cooldown_lapse" },
    });
    expect(
      flow.inngestSent.find((event) => event.id === cooldownLapseArmedEventId(writeKey)),
    ).toMatchObject({
      data: { conversationId, writeKey, cooldownSeconds: 1, ...COOLDOWN_LAPSE_CAPS },
    });
    // The keyed write's retry budget.
    const history = await flow.temporal.client.workflow.getHandle(recoverId).fetchHistory();
    const scheduled = expectDefined(
      history.events?.find((e) => e.activityTaskScheduledEventAttributes)
        ?.activityTaskScheduledEventAttributes,
      "the keyed write",
    );
    expect(scheduled.activityType?.name).toBe("writeConversationCooldown");
    expect(scheduled.retryPolicy).toMatchObject({ maximumAttempts: 5 });
    await recordHistory(flow, "recover-conversation", recoverId, null);
    await recordHistory(flow, "cooldown-lapse-wake", wakeId, null);
  });

  it("advances the cooldown once when the write's first attempt commits and its result is lost", async () => {
    const conversationId = await seedConversation();
    const runId = randomUUID();
    committedThenLost.add(runId);

    expect(await resultOf(await report(conversationId, runId))).toEqual({
      status: "cooldown_armed",
      cooldownSeconds: 60,
      consecutiveFailures: 1,
    });

    expect(writeCalls.filter((call) => call.runId === runId)).toHaveLength(2);
    const [row] = await runInTx((tx) =>
      tx
        .select({ cooldownState: conversations.cooldownState })
        .from(conversations)
        .where(eq(conversations.id, conversationId)),
    );
    expect(row?.cooldownState).toMatchObject({
      consecutiveFailures: 1,
      cooldownSeconds: 60,
      writeKey: `errored-${runId}`,
    });
    const lapseArmedId = cooldownLapseArmedEventId(`errored-${runId}`);
    expect(flow.inngestSent.filter((event) => event.id === lapseArmedId)).toHaveLength(1);
  });

  it("wakes each of two epochs whose timestamps coincide", async () => {
    // A clear between two first failures, and a clock that reads the same
    // millisecond for both.
    const conversationId = randomUUID();
    const epoch = newEpoch();
    const [first, second] = [randomUUID(), randomUUID()];
    for (const runId of [first, second]) {
      writes.set(runId, { ok: true, value: armed(runId, epoch, 1) });
      checks.set(`errored-${runId}`, [{ kind: "lapsed" }]);
    }

    await resultOf(await report(conversationId, first));
    await resultOf(await report(conversationId, second));

    for (const runId of [first, second]) {
      const writeKey = `errored-${runId}`;
      expect(
        await resultOf(
          flowWorkflowId(cooldownLapseWakeFunction.id, cooldownLapseArmedEventId(writeKey)),
        ),
      ).toEqual({ kind: "woken", checks: 1 });
      expect(sentIds()).toContain(cooldownLapseWakeEventId(writeKey));
    }
  });

  it("arms no lapse wake for a later failure of the streak", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    const writeKey = `errored-${runId}`;
    writes.set(runId, { ok: true, value: armed(runId, newEpoch(), 2) });

    await resultOf(await report(conversationId, runId));

    expect(sentIds()).toContain(cooldownEnteredEventId(runId));
    expect(sentIds()).not.toContain(cooldownLapseArmedEventId(writeKey));
    expect(
      await statusOf(
        flowWorkflowId(cooldownLapseWakeFunction.id, cooldownLapseArmedEventId(writeKey)),
      ),
    ).toBeNull();
  });

  it("emits nothing for a settled turn, a superseded write or a missing conversation", async () => {
    const settled = randomUUID();
    const missing = randomUUID();
    const superseded = randomUUID();
    writes.set(settled, { ok: true, value: { kind: "settled", status: "completed" } });
    writes.set(superseded, { ok: true, value: { kind: "superseded" } });
    writes.set(missing, { ok: false, error: { kind: "conversation_not_found" } });

    expect(await resultOf(await report(randomUUID(), settled))).toEqual({
      status: "skipped",
      reason: "turn_settled",
    });
    expect(await resultOf(await report(randomUUID(), missing))).toEqual({
      status: "skipped",
      reason: "conversation_not_found",
    });
    expect(await resultOf(await report(randomUUID(), superseded))).toEqual({
      status: "skipped",
      reason: "write_superseded",
    });
    expect(sentIds()).not.toContain(cooldownEnteredEventId(settled));
    expect(sentIds()).not.toContain(cooldownEnteredEventId(superseded));
    expect(sentIds()).not.toContain(cooldownEnteredEventId(missing));
  });

  it("writes once for a report delivered twice", async () => {
    const conversationId = randomUUID();
    const runId = randomUUID();
    writes.set(runId, { ok: true, value: armed(runId, newEpoch(), 2) });

    const first = await report(conversationId, runId);
    await resultOf(first);
    const second = await report(conversationId, runId);

    expect(second).toBe(first);
    expect(writeCalls.filter((call) => call.runId === runId)).toHaveLength(1);
  });
});

describe("cooldown-lapse-wake", () => {
  it("ends with no emit when a newer epoch holds the conversation", async () => {
    const conversationId = randomUUID();
    const writeKey = `errored-${randomUUID()}`;
    checks.set(writeKey, [{ kind: "superseded" }]);

    expect(
      await resultOf(await armLapse(conversationId, writeKey, 1, COOLDOWN_LAPSE_CAPS)),
    ).toEqual({
      kind: "superseded",
      checks: 1,
    });
    expect(sentIds()).not.toContain(cooldownLapseWakeEventId(writeKey));
  });

  it("runs once per arming write, and two of one conversation at once", async () => {
    const conversationId = randomUUID();
    const first = `errored-${randomUUID()}`;
    const second = `errored-${randomUUID()}`;
    checks.set(first, [{ kind: "lapsed" }]);
    checks.set(second, [{ kind: "lapsed" }]);

    const firstId = await armLapse(conversationId, first, 2, COOLDOWN_LAPSE_CAPS);
    const secondId = await armLapse(conversationId, second, 2, COOLDOWN_LAPSE_CAPS);
    expect(await armLapse(conversationId, first, 2, COOLDOWN_LAPSE_CAPS)).toBe(firstId);

    // Both sleep out their cooldown side by side, neither queued behind the other.
    await until(
      async () =>
        (await statusOf(firstId)) === "RUNNING" && (await statusOf(secondId)) === "RUNNING",
      15_000,
    );
    expect(
      await flow.temporal.client.workflow.getHandle(firstId).query(cooldownLapseStateQuery),
    ).toEqual({ phase: "sleeping", checks: 0 });
    await Promise.all([resultOf(firstId), resultOf(secondId)]);
    expect(checkCalls.filter((call) => call === first)).toHaveLength(1);
    expect(checkCalls.filter((call) => call === second)).toHaveLength(1);
    expect(
      flow.inngestSent.filter((event) => event.id === cooldownLapseWakeEventId(first)),
    ).toHaveLength(1);
  });

  it("fails its last allowed wait as cooldown_lapse_unconfirmed, which the lane reports", {
    timeout: 60_000,
  }, async () => {
    const conversationId = randomUUID();
    const writeKey = `errored-${randomUUID()}`;
    checks.set(writeKey, [{ kind: "wait", remainingMs: 10 }]);

    const wakeId = await armLapse(conversationId, writeKey, 1, { maxChecks: 3, minRecheckMs: 200 });

    await expect(resultOf(wakeId)).rejects.toThrow();
    expect(checkCalls.filter((call) => call === writeKey)).toHaveLength(3);
    await until(() => begun(flow.journal, `on-failure:failed:${wakeId}`).length === 1, 15_000);
    const [reported] = begun(flow.journal, `on-failure:failed:${wakeId}`);
    expect(expectDefined(reported, "report").data).toMatchObject({
      functionId: "cooldown-lapse-wake",
      jobId: wakeId,
      reason: "failed",
      failure: { type: "cooldown_lapse_unconfirmed" },
    });
    expect(sentIds()).not.toContain(cooldownLapseWakeEventId(writeKey));
    await recordHistory(flow, "cooldown-lapse-wake-unconfirmed", wakeId, null);
  });

  it("fails when a check runs out of attempts, which the lane reports", {
    timeout: 60_000,
  }, async () => {
    const conversationId = randomUUID();
    const writeKey = `errored-${randomUUID()}`;
    checks.set(writeKey, ["throw"]);

    const wakeId = await armLapse(conversationId, writeKey, 1, COOLDOWN_LAPSE_CAPS);

    await expect(resultOf(wakeId)).rejects.toThrow();
    expect(checkCalls.filter((call) => call === writeKey)).toHaveLength(5);
    await until(() => begun(flow.journal, `on-failure:failed:${wakeId}`).length === 1, 15_000);
    const [reported] = begun(flow.journal, `on-failure:failed:${wakeId}`);
    expect(expectDefined(reported, "report").data).toMatchObject({
      functionId: "cooldown-lapse-wake",
      reason: "failed",
    });
  });
});
