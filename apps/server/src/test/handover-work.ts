/**
 * The work a handover's steps re-arm, seeded over PGlite as its own
 * transitions leave it, and every step over the real stores.
 */

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { mock } from "vitest-mock-extended";
import { DrizzleCodingStore } from "../agent/coding/store/index.js";
import type { HandoverStepsDeps } from "../agent/cutover/handover-steps.js";
import { GATHER, PLAN_GATE, validPipelineDefinition } from "../agent/pipeline/test-fixtures.js";
import type { CooldownState, CutoverStatusValue } from "../agent/store/schema.js";
import { conversations, orchestrationCutovers, turns } from "../agent/store/schema.js";
import type { Database, Transactor } from "../db/index.js";
import type { SandboxClient } from "../sandbox/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { DrizzleSkillDraftStore } from "../skills/store/drafts.js";
import type { Dispatcher } from "../temporal/flow/dispatcher.js";
import { owedEvents } from "../temporal/store/schema.js";
import { inboundMessages } from "../transport/store/schema.js";
import type { seedConversation } from "./agent-store-fixtures.js";
import { expectDefined, expectOk } from "./assertions.js";
import { seedDraft } from "./skill-drafts.js";
import { J, stageRunHarness } from "./stage-runs.js";
import { admitUserTurn } from "./turn-preparation.js";

/** A fail names no cursor: only its conversation is read. */
const NO_CURSOR = { runId: "", stageIndex: 0, iteration: 0 };

export type SeededConversation = Awaited<ReturnType<typeof seedConversation>>;

export function handoverWork(db: Database, tx: Transactor) {
  const h = stageRunHarness(db, tx);
  const { turnStore: agentStore } = h.deps;

  /** Another conversation of `conv`'s user and profile. */
  async function sibling(conv: SeededConversation): Promise<SeededConversation> {
    const { userId, profileId } = conv;
    const { id } = await tx((trx) =>
      agentStore.createConversation(trx, { userId, profileId, isPrivate: true }),
    );
    return { ...conv, conversationId: id };
  }

  /** A `pending` chat row; its id. */
  async function waitingRow({ conversationId }: SeededConversation): Promise<string> {
    const [row] = await db
      .insert(inboundMessages)
      .values({
        source: "scheduled",
        batchStatus: "pending",
        idempotencyKey: `scheduled:${randomUUID()}`,
        conversationId,
        content: "waiting",
        platformTs: new Date(),
      })
      .returning({ id: inboundMessages.id });
    return expectDefined(row, "inbound row").id;
  }

  /** An open chat turn over one row, with another deferred to it. */
  async function heldTurn(conv: SeededConversation) {
    const { turnId, executionKey } = await admitUserTurn(db, tx, conv.conversationId, "claimed");
    const deferredId = await waitingRow(conv);
    await underLock(conv, (trx, locked) =>
      agentStore.deferToTurn(trx, locked, turnId, [deferredId]),
    );
    return { turnId, executionKey, deferredId };
  }

  /** `write` behind the conversation's write, as a turn's transitions run. */
  function underLock<T>(
    { conversationId }: SeededConversation,
    write: (
      ...args: [
        Parameters<Parameters<Transactor>[0]>[0],
        NonNullable<Awaited<ReturnType<typeof agentStore.lockConversationForTurn>>>,
      ]
    ) => Promise<T>,
  ): Promise<T> {
    return tx(async (trx) =>
      write(
        trx,
        expectDefined(await agentStore.lockConversationForTurn(trx, conversationId), "lock"),
      ),
    );
  }

  const writeCooldown = ({ conversationId }: SeededConversation, state: CooldownState) =>
    tx((trx) => agentStore.writeCooldownState(trx, conversationId, state));

  /** An `owed` fire of a new daily task at `scheduledFor`; the task's id. */
  async function owedFire(
    { userId, profileId }: SeededConversation,
    scheduledFor: Date,
  ): Promise<string> {
    return tx(async (trx) => {
      const { id: taskId, scheduleId } = await agentStore.createScheduledTask(trx, {
        userId,
        profileId,
        kind: "recurring",
        cron: "0 9 * * *",
        timezone: "UTC",
        prompt: "p",
        nextRunAt: scheduledFor,
        enabled: true,
        lateness: { kind: "next_occurrence" },
        origin: { kind: "unclassed" },
        source: "wizard",
      });
      await agentStore.insertOrRecoverFire(trx, {
        scheduleId,
        scheduledFor,
        missedSlots: 0,
        expiresAt: null,
        initial: { status: "owed" },
      });
      return taskId;
    });
  }

  const readTurn = async (turnId: string) =>
    expectDefined((await db.select().from(turns).where(eq(turns.id, turnId)))[0], "turn");

  const readCooldown = async ({ conversationId }: SeededConversation) =>
    (await db.select().from(conversations).where(eq(conversations.id, conversationId)))[0]
      ?.cooldownState ?? null;

  /** The handover's row, in `status`, to a namespace of its own; its id. */
  async function handoverRow(status: CutoverStatusValue): Promise<string> {
    const [row] = await db
      .insert(orchestrationCutovers)
      .values({ kind: "inngest_to_temporal", status, namespaceId: randomUUID() })
      .returning({ id: orchestrationCutovers.id });
    return expectDefined(row, "handover row").id;
  }

  /** A refused row under `eventId` whose payload no build parses. */
  async function unparseableRefusal(eventId: string): Promise<void> {
    await db.insert(owedEvents).values({
      eventId,
      event: { name: "retired/event", data: { retired: true } },
      status: "refused",
      refusalReason: "unparseable",
      refusalIssues: "planted",
    });
  }

  const codingStore = new DrizzleCodingStore();
  const draftStore = new DrizzleSkillDraftStore();

  /** One item for every step, each in a conversation of its own. */
  async function seedEveryKind(conv: SeededConversation): Promise<void> {
    await heldTurn(conv);

    const failed = await sibling(conv);
    const { executionKey } = await heldTurn(failed);
    await h.fail({ ...failed, cursor: NO_CURSOR }, executionKey, "internal");
    await db.delete(owedEvents);

    const answered = await sibling(conv);
    await tx((trx) =>
      agentStore.insertMessage(trx, {
        conversationId: answered.conversationId,
        role: "assistant",
        content: "reply",
        lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
        firstInboundMessageId: null,
        ...answered.stamp,
      }),
    );
    await owedFire(conv, new Date("2026-12-08T09:00:00Z"));

    const start = async (stage: typeof GATHER) =>
      h.startRun(await sibling(conv), stage, validPipelineDefinition(), null);
    const parked = await start(PLAN_GATE);
    await tx((trx) => h.deps.runStore.parkAtGate(trx, parked.cursor));
    await h.openTurnOf(await start(GATHER), J);

    const repo = await tx((trx) =>
      codingStore.insertRepo(trx, {
        name: "repo",
        localPath: "/repo",
        defaultBranch: "main",
        remoteUrl: "git@github.com:user/repo.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 1,
        taskWallTimeSeconds: 1,
        maxConcurrentTasks: 1,
      }),
    ).then(expectOk);
    const task = {
      repoId: repo.id,
      goal: "g",
      triggerSource: "user",
      backend: "claude",
    } as const;
    await tx((trx) => codingStore.insertTask(trx, task));
    const { id } = await tx((trx) => codingStore.insertTask(trx, task));
    await tx((trx) => codingStore.transitionTaskStatus(trx, id, "queued", "planning"));
    await seedDraft(tx, conv.userId);
  }

  const dispatcher = mock<Pick<Dispatcher, "emit" | "startRun">>();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  dispatcher.startRun.mockResolvedValue(ok(undefined));
  const sandbox = mock<Pick<SandboxClient, "deleteByTaskId">>();

  /** What boot gives the steps, over the real stores. */
  const stepsDeps: HandoverStepsDeps = {
    agentStore,
    runStore: h.deps.runStore,
    stageRuns: h.deps.stageRuns,
    owedEvents: h.deps.owedEvents,
    draftStore,
    dispatcher,
    idleTimeoutMs: 60 * 60 * 1000,
    coding: {
      store: codingStore,
      secretsStore: mock<SecretsStore>(),
      codingSandbox: { kind: "configured", sandbox, askpassBaseDir: "/nonexistent/askpass" },
      githubRequestTimeoutMs: 1000,
    },
  };

  return {
    h,
    agentStore,
    codingStore,
    dispatcher,
    sandbox,
    stepsDeps,
    sibling,
    waitingRow,
    heldTurn,
    underLock,
    writeCooldown,
    owedFire,
    readTurn,
    readCooldown,
    handoverRow,
    unparseableRefusal,
    seedEveryKind,
  };
}
