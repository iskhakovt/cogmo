/// <reference path="../../../test/vitest.d.ts" />

/**
 * A lost Temporal and a restored database, with `cogmo` as a deployment runs
 * it (design/temporal-rebuild.md → Tests): `serve` and `cogmo temporal
 * rebuild` in processes of their own, crashes by SIGKILL, and a namespace per
 * loss. The model is a stub, so the file has no cassette. Every message,
 * prompt and reply is a planted text: no history and no output may hold one.
 */

import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { withDatabase } from "../../../test/integration-database.js";
import { bootstrapCore } from "../../boot/core.js";
import { temporalFunctions } from "../../boot/runtime.js";
import type { CoreDeps } from "../../boot/stages.js";
import { createOrchestration, type Orchestration } from "../../boot/temporal.js";
import { type Database, db } from "../../db/index.js";
import * as schema from "../../db/schemas.js";
import {
  buildInboundArrivedEvent,
  buildPipelineGateTapEvent,
  buildPipelineStageDueEvent,
  buildScheduledTaskFireEvent,
  pipelineGateKey,
} from "../../temporal/events.js";
import { flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import { readableHistory, until } from "../../temporal/test/harness.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  type CogmoExit,
  type CogmoProcess,
  printEarlyExit,
  runCogmo,
  startCogmo,
  startServe,
} from "../../test/cogmo-process.js";
import { addTestDirectClient, type TestDirectClient } from "../../test/direct-client.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { createIsolatedUser } from "../../test/isolated-user.js";
import { type ModelStub, startModelStub } from "../../test/model-stub.js";
import { connectNamespace, createNamespace } from "../../test/temporal-namespace.js";
import { channelSessions, channels } from "../../transport/store/schema.js";
import type { Stage } from "../pipeline/types.js";
import { addProvider } from "../provider/add-provider.js";

// `serve` runs in a process of its own here, so this one publishes on the same
// fixed queue; the namespaces are the file's own.
vi.unmock("../../temporal/task-queue.js");

const { conversations, messages, modelProviders, orchestrationCutovers, pipelineRuns } = schema;
const { profiles, scheduledTasks, scheduleFires, turns } = schema;

const CHAT = "planted-chat-61d0";
const SECOND_CHAT = "planted-second-chat-a7f3";
const STAGE = "planted-stage-2c9e";
const AFTER_GATE = "planted-after-gate-84bb";
const FIRE = "planted-fire-f015";
const TOOL_CONTENT = "planted-tool-input-3d72";
const REPLY = "planted-reply-9e4c";
const PIPELINE = "planted-pipeline-50aa";
const PLANTED = [
  CHAT,
  SECOND_CHAT,
  STAGE,
  AFTER_GATE,
  FIRE,
  TOOL_CONTENT,
  REPLY,
  PIPELINE,
] as const;

const namespaceName = () => `rebuild-${randomUUID()}`;
const [A, B, C, D] = [namespaceName(), namespaceName(), namespaceName(), namespaceName()];
const ids: Record<string, string> = {};

/** Texts whose model call never returns. */
const held = new Set<string>();
/** Texts whose model call is in flight. */
const reached = new Set<string>();

let model: ModelStub;
let core: CoreDeps;
let client: TestDirectClient;
let directChannelId: string;
let copyUrl: string;
/** Every `cogmo` started, for its output and the teardown. */
const processes: CogmoProcess[] = [];
const outputs: string[] = [];

beforeAll(async () => {
  for (const name of [A, B, C, D]) ids[name] = await createNamespace(name);
  model = await startModelStub((body) => {
    // A stage calls a tool first, so a call that is held is its second.
    if (body.includes(STAGE) && !body.includes("tool_result")) {
      return {
        kind: "tool",
        name: "core_memory_update",
        input: { key: "projects", content: TOOL_CONTENT },
      };
    }
    for (const text of held) {
      if (body.includes(text)) {
        reached.add(text);
        return { kind: "hold" };
      }
    }
    return { kind: "text", text: REPLY };
  });
  core = await bootstrapCore();
  const { providerId } = expectOk(
    await addProvider(core, {
      name: "rebuild-stub",
      type: "anthropic",
      baseUrl: model.url,
      apiKey: "stub",
      validation: { valid: true },
    }),
  );
  await db
    .insert(modelProviders)
    .values({ model: "stub-model", providerId, position: 0, userSelectable: true });
  client = await addTestDirectClient(core, "rebuild");
  const [direct] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.type, "direct"));
  directChannelId = expectDefined(direct, "direct channel").id;
}, 120_000);

afterAll(async () => {
  for (const process of processes) await process.kill();
  await model?.close();
});

interface Seat {
  userId: string;
  profileId: string;
  conversationId: string;
  sessionId: string;
}

/** A user with one routed conversation, so what a test's item writes counts under its user. */
async function seat(): Promise<Seat> {
  const userId = await createIsolatedUser(db);
  const profile = await core.runInTx((tx) =>
    core.agentStore
      .createProfile(tx, {
        userId,
        name: `rebuild-${userId}`,
        basePrompt: "You answer.",
        model: "stub-model",
        toolSet: ["core_memory_update"],
      })
      .then(expectOk),
  );
  await db.update(profiles).set({ autoRecall: "off" }).where(eq(profiles.id, profile.id));
  const conversation = await core.runInTx((tx) =>
    core.agentStore.createConversation(tx, { userId, profileId: profile.id, isPrivate: true }),
  );
  const [session] = await db
    .insert(channelSessions)
    .values({
      channelId: directChannelId,
      platformAddress: client.sessionAddress(randomUUID()),
      conversationId: conversation.id,
      status: "active",
      receive: "routed",
    })
    .returning({ id: channelSessions.id });
  return {
    userId,
    profileId: profile.id,
    conversationId: conversation.id,
    sessionId: expectDefined(session, "session").id,
  };
}

const owe = (events: OwedEvent[]) =>
  core.runInTx((tx) => core.owedEventStore.record(tx, events)).then(() => undefined);

/** A message as a channel admits it: the row, and the event its transaction owes. */
async function say(to: Seat, content: string): Promise<void> {
  const { id } = await core.runInTx((tx) =>
    core.transportStore.persistInbound(tx, {
      source: "user",
      channelSessionId: to.sessionId,
      conversationId: to.conversationId,
      content,
      platformTs: new Date(),
    }),
  );
  await owe([
    buildInboundArrivedEvent({ conversationId: to.conversationId, inboundMessageId: id }),
  ]);
}

const agentic = (id: string, instructions: string): Stage => ({
  id,
  kind: "agentic",
  instructions,
  output: { kind: "text" },
});
const GATE: Stage = {
  id: "gate",
  kind: "gate",
  instructions: PIPELINE,
  gate: { timeout: "1d", onTimeout: { kind: "abort" } },
};

/** A running run on its first stage, whose event no one owes; its id. */
async function createRun(at: Seat, stages: [Stage, ...Stage[]]): Promise<string> {
  const run = await core.runInTx(async (tx) => {
    const definition = await core.pipelineStore.insertDefinition(tx, {
      userId: at.userId,
      name: PIPELINE,
      sourceText: PIPELINE,
      compiled: { name: PIPELINE, trigger: { kind: "command", phrase: PIPELINE }, stages },
    });
    return core.pipelineRunStore.createRun(tx, {
      definitionId: definition.id,
      conversationId: at.conversationId,
      stage: { id: stages[0].id, index: 0 },
      originTurnId: null,
    });
  });
  return run.id;
}

const stageDue = (runId: string, { conversationId }: Seat, stageIndex: number) =>
  buildPipelineStageDueEvent({ runId, conversationId, stageIndex, iteration: 0 });

/** A running run on its first stage, whose event is `owed`; its id. */
async function startRun(at: Seat, stages: [Stage, ...Stage[]]): Promise<string> {
  const runId = await createRun(at, stages);
  await owe([stageDue(runId, at, 0)]);
  return runId;
}

/** An `owed` fire, its event lost unless the caller owes it; the event. */
async function owedFire(at: Seat) {
  const scheduledFor = new Date(Math.floor(Date.now() / 60_000) * 60_000);
  const taskId = await core.runInTx(async (tx) => {
    const { id, scheduleId } = await core.agentStore.createScheduledTask(tx, {
      userId: at.userId,
      profileId: at.profileId,
      kind: "recurring",
      cron: "0 0 1 1 *",
      timezone: "UTC",
      prompt: FIRE,
      nextRunAt: new Date(Date.now() + 86_400_000),
      enabled: true,
      lateness: { kind: "next_occurrence" },
      origin: { kind: "unclassed" },
      source: "wizard",
    });
    await core.agentStore.insertOrRecoverFire(tx, {
      scheduleId,
      scheduledFor,
      missedSlots: 0,
      expiresAt: null,
      initial: { status: "owed" },
    });
    return id;
  });
  return buildScheduledTaskFireEvent({ taskId, scheduledFor: scheduledFor.toISOString() });
}

/** The rows holding the model's reply in the user's conversations; a tool call is a row too, and no reply. */
async function replies(database: Database, { userId }: Seat): Promise<number> {
  const rows = await database
    .select({ content: messages.content })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(conversations.userId, userId), eq(messages.role, "assistant")));
  return rows.filter(({ content }) => JSON.stringify(content).includes(REPLY)).length;
}

async function runOf(database: Database, runId: string) {
  const [row] = await database.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId));
  return expectDefined(row, "run");
}

const runIs = (database: Database, runId: string, status: string) => async () =>
  (await runOf(database, runId)).status === status;

/** Whether every one of the workflows has closed, however it ended. */
const closed = (namespace: string, workflowIds: string[]) => async () => {
  const temporal = await connectNamespace(namespace);
  try {
    const described = await Promise.all(
      workflowIds.map((id) => temporal.client.workflow.getHandle(id).describe()),
    );
    return described.every(({ status }) => status.name !== "RUNNING");
  } finally {
    await temporal.close();
  }
};

async function fireStatus(database: Database, taskId: string): Promise<string> {
  const [row] = await database
    .select({ status: scheduleFires.status })
    .from(scheduleFires)
    .innerJoin(scheduledTasks, eq(scheduledTasks.scheduleId, scheduleFires.scheduleId))
    .where(eq(scheduledTasks.id, taskId));
  return expectDefined(row, "fire").status;
}

const turnStatuses = async (at: Seat) =>
  (
    await db
      .select({ status: turns.status })
      .from(turns)
      .where(eq(turns.conversationId, at.conversationId))
      .orderBy(asc(turns.id))
  ).map(({ status }) => status);

const handovers = (database: Database) =>
  database
    .select({
      kind: orchestrationCutovers.kind,
      status: orchestrationCutovers.status,
      namespaceId: orchestrationCutovers.namespaceId,
    })
    .from(orchestrationCutovers)
    .orderBy(asc(orchestrationCutovers.id));

/** A `serve` the test ends, or that refuses, before it finishes booting. */
async function boot(namespace: string, databaseUrl: string): Promise<CogmoProcess> {
  const serve = await startCogmo(["serve"], {
    TEMPORAL_NAMESPACE: namespace,
    DATABASE_URL: databaseUrl,
  });
  processes.push(serve);
  return serve;
}

/** `serve` on `namespace`, working. */
async function serving(namespace: string, databaseUrl = fileDatabaseUrl()): Promise<CogmoProcess> {
  const serve = await startServe({ TEMPORAL_NAMESPACE: namespace, DATABASE_URL: databaseUrl });
  processes.push(serve);
  return serve;
}

async function rebuild(namespace: string, databaseUrl = fileDatabaseUrl()) {
  // A killed `serve`'s backends outlive it by a moment.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const exit = await runCogmo(["temporal", "rebuild"], {
      TEMPORAL_NAMESPACE: namespace,
      DATABASE_URL: databaseUrl,
    });
    outputs.push(exit.stdout + exit.stderr);
    if (!exit.stderr.includes("`serve` is running") || Date.now() > deadline) return exit;
  }
}

async function holds(namespace: string): Promise<{ workflows: number; schedules: number }> {
  const temporal = await connectNamespace(namespace);
  try {
    const { count: workflows } = await temporal.client.workflow.count();
    let schedules = 0;
    for await (const _ of temporal.client.schedule.list()) schedules++;
    return { workflows, schedules };
  } finally {
    await temporal.close();
  }
}

/** Publish `events` to `namespace`, leaving no owed row. */
async function publish(
  namespace: string,
  events: Parameters<Orchestration["publisher"]["send"]>[0],
): Promise<void> {
  const temporal = await connectNamespace(namespace);
  try {
    const { publisher } = createOrchestration(
      { ...temporal, namespaceId: expectDefined(ids[namespace], "namespace id") },
      temporalFunctions(),
    );
    await publisher.send(events);
  } finally {
    await temporal.close();
  }
}

/** Tap the gate's approval, as a channel's edge publishes it. */
const approve = (namespace: string, runId: string) =>
  publish(
    namespace,
    buildPipelineGateTapEvent({
      runId,
      gateKey: pipelineGateKey(runId, 0, 0),
      decision: "approved",
    }),
  );

const WAIT = 60_000;

describe("a lost Temporal", { timeout: 600_000 }, () => {
  let chat: Seat;
  let staged: { at: Seat; runId: string };
  let gated: { at: Seat; runId: string };
  let fired: { at: Seat; taskId: string };

  it("is refused by serve, recorded by the command and re-armed by the next boot, each item finishing once", async () => {
    held.add(CHAT).add(STAGE);
    const serve = await serving(A);
    chat = await seat();
    await say(chat, CHAT);
    const stageSeat = await seat();
    staged = { at: stageSeat, runId: await startRun(stageSeat, [agentic("work", STAGE)]) };
    const gateSeat = await seat();
    gated = {
      at: gateSeat,
      runId: await startRun(gateSeat, [GATE, agentic("after", AFTER_GATE)]),
    };
    await until(
      async () =>
        reached.has(CHAT) &&
        reached.has(STAGE) &&
        (await runOf(db, gated.runId)).status === "waiting_gate",
      WAIT,
    );
    await serve.kill();
    const fireSeat = await seat();
    // Its workflow was lost with the namespace.
    fired = { at: fireSeat, taskId: (await owedFire(fireSeat)).data.taskId };

    const before = await handovers(db);
    const onB = await boot(B, fileDatabaseUrl());
    let exit: CogmoExit | undefined;
    void onB.exited.then((ended) => {
      exit = ended;
    });
    // A `serve` that starts on the namespace never exits.
    await until(() => exit !== undefined, WAIT);
    const refused = await onB.exited;

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(ids[A]);
    expect(refused.stderr).toContain(ids[B]);
    expect(refused.stderr).toContain("cogmo temporal rebuild");
    expect(before).toEqual([{ kind: "inngest_to_temporal", status: "done", namespaceId: ids[A] }]);
    expect(await handovers(db)).toEqual(before);
    expect(await turnStatuses(chat)).toEqual(["open"]);
    expect(await holds(B)).toEqual({ workflows: 0, schedules: 0 });

    const recorded = await rebuild(B);
    expect(recorded.code).toBe(0);
    expect(recorded.stdout).toMatch(/held-turn: 1\n/);
    expect(recorded.stdout).toMatch(/scheduled-task-fire: 1\n/);
    expect(recorded.stdout).toMatch(/pipeline-gate-waiter: 1\n/);
    expect(recorded.stdout).toMatch(/pipeline-stage-runner: 1\n/);
    expect(recorded.stdout).toContain("start serve to re-arm");
    expect(await rebuild(B)).toMatchObject({
      code: 0,
      stdout: "already recorded; start serve\n",
    });

    held.clear();
    const rebuilt = await serving(B);
    expect(rebuilt.output()).toContain("cutover re-arm done");
    await until(async () => (await replies(db, chat)) > 0, WAIT);
    await until(runIs(db, staged.runId, "completed"), WAIT);
    await until(async () => (await replies(db, fired.at)) > 0, WAIT);

    expect(await turnStatuses(chat)).toEqual(["failed", "completed"]);
    expect(await turnStatuses(staged.at)).toEqual(["failed", "completed"]);
    expect(await fireStatus(db, fired.taskId)).toBe("dispatched");
    expect((await runOf(db, gated.runId)).stageCheckpoint).toMatchObject({ waiter: 1 });
    expect(await handovers(db)).toEqual([
      { kind: "inngest_to_temporal", status: "superseded", namespaceId: ids[A] },
      { kind: "temporal_rebuild", status: "done", namespaceId: ids[B] },
    ]);
  });

  it("again after done, with a boot killed between two steps: the next boot finishes", async () => {
    held.add(SECOND_CHAT);
    const second = await seat();
    await say(second, SECOND_CHAT);
    await until(() => reached.has(SECOND_CHAT), WAIT);
    await expectDefined(processes.at(-1), "serve").kill();
    expect((await rebuild(C)).code).toBe(0);
    held.clear();

    // The scheduled fires' step waits on this lock, after the held turns' step.
    const blocker = postgres(fileDatabaseUrl(), { max: 1 });
    const observer = postgres(fileDatabaseUrl(), { max: 1 });
    try {
      await blocker.begin(async (sql) => {
        await sql`LOCK TABLE schedule_fires IN ACCESS EXCLUSIVE MODE`;
        const killed = await boot(C, fileDatabaseUrl());
        printEarlyExit(killed);
        await until(async () => {
          // On a connection of its own: a transaction reads one snapshot of the view.
          const rows = await observer`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = 'cogmo serve'
              AND wait_event_type = 'Lock'`;
          return rows.length > 0;
        }, WAIT);
        expect(await turnStatuses(second)).toEqual(["failed"]);
        await killed.kill();
      });
    } finally {
      await blocker.end();
      await observer.end();
    }
    expect((await handovers(db)).at(-1)).toEqual({
      kind: "temporal_rebuild",
      status: "rearming",
      namespaceId: ids[C],
    });

    await serving(C);
    await until(async () => (await replies(db, second)) > 0, WAIT);
    await approve(C, gated.runId);
    await until(runIs(db, gated.runId, "completed"), WAIT);

    expect(await turnStatuses(second)).toEqual(["failed", "completed"]);
    // Two losses, and each item still finished once.
    const seats = { chat, staged: staged.at, gated: gated.at, fired: fired.at, second };
    for (const [item, at] of Object.entries(seats)) {
      expect(await replies(db, at), item).toBe(1);
      expect(
        (await turnStatuses(at)).filter((s) => s === "completed"),
        item,
      ).toHaveLength(1);
    }
    expect((await handovers(db)).map(({ status }) => status)).toEqual([
      "superseded",
      "superseded",
      "done",
    ]);
  });
});

describe("a restored database", { timeout: 600_000 }, () => {
  it("re-arms work published before the backup, and runs again the stage and fire ids used since", async () => {
    await expectDefined(processes.at(-1), "serve").kill();
    const stageSeat = await seat();
    const runId = await createRun(stageSeat, [
      agentic("work", AFTER_GATE),
      agentic("more", AFTER_GATE),
    ]);
    const fireSeat = await seat();
    const fire = await owedFire(fireSeat);
    // Their workflows wait on C for a worker, so the backup owes neither event.
    await publish(C, [stageDue(runId, stageSeat, 0), fire]);
    copyUrl = await copyDatabase();

    const ahead = await serving(C);
    await until(runIs(db, runId, "completed"), WAIT);
    await until(async () => (await replies(db, fireSeat)) > 0, WAIT);
    // The first stage's re-arm has an id of the handover's; the second's recurs.
    const recurring = [
      flowWorkflowId("pipeline-stage-runner", stageDue(runId, stageSeat, 1).id),
      flowWorkflowId("scheduled-task-fire", fire.id),
    ];
    // Each workflow has steps left once its row is final.
    await until(closed(C, recurring), WAIT);
    await ahead.kill();

    expect((await rebuild(D, copyUrl)).code).toBe(0);
    await serving(D, copyUrl);
    const sql = postgres(copyUrl, { max: 2 });
    try {
      const copy = drizzle({ client: sql, schema });
      expect(await fireStatus(db, fire.data.taskId)).toBe("dispatched");
      await until(runIs(copy, runId, "completed"), WAIT);
      await until(async () => (await replies(copy, fireSeat)) > 0, WAIT);
      expect(await replies(copy, stageSeat)).toBe(2);
      expect(await replies(copy, fireSeat)).toBe(1);
    } finally {
      await sql.end();
    }

    await until(closed(D, recurring), WAIT);
    for (const namespace of [C, D]) {
      const temporal = await connectNamespace(namespace);
      try {
        for (const id of recurring) {
          const { status } = await temporal.client.workflow.getHandle(id).describe();
          expect([namespace === C ? "before" : "after", id, status.name]).toEqual([
            namespace === C ? "before" : "after",
            id,
            "COMPLETED",
          ]);
        }
      } finally {
        await temporal.close();
      }
    }
  });
});

/** Copy the file's database under another name; the copy's URL. */
async function copyDatabase(): Promise<string> {
  const source = new URL(fileDatabaseUrl()).pathname.slice(1);
  const name = `${source}_copy`;
  const adminUrl = inject("postgresAdminUrl");
  const admin = postgres(adminUrl, { max: 1 });
  try {
    // A database in use can't be a template.
    await admin`ALTER DATABASE ${admin(source)} WITH ALLOW_CONNECTIONS false`;
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${source}`;
    await until(async () => {
      const rows = await admin`SELECT 1 FROM pg_stat_activity WHERE datname = ${source}`;
      return rows.length === 0;
    }, 30_000);
    await admin`CREATE DATABASE ${admin(name)} TEMPLATE ${admin(source)}`;
  } finally {
    await admin`ALTER DATABASE ${admin(source)} WITH ALLOW_CONNECTIONS true`;
    await admin.end();
  }
  return withDatabase(adminUrl, name);
}

describe("what a rebuild leaves behind", { timeout: 120_000 }, () => {
  it.each([
    ["the first", B],
    ["the second", C],
    ["the restored database's", D],
  ])("no planted text in any history of %s namespace", async (_label, namespace) => {
    const temporal = await connectNamespace(namespace);
    let read = 0;
    try {
      for await (const { workflowId, runId } of temporal.client.workflow.list()) {
        const text = readableHistory(
          await temporal.client.workflow.getHandle(workflowId, runId).fetchHistory(),
        );
        for (const planted of PLANTED) expect(text, workflowId).not.toContain(planted);
        read++;
      }
    } finally {
      await temporal.close();
    }
    expect(read).toBeGreaterThan(0);
  });

  it("no planted text in the output of the command or of serve", () => {
    const written = [...outputs, ...processes.map((process) => process.output())].join("\n");
    for (const planted of PLANTED) expect(written).not.toContain(planted);
  });
});
