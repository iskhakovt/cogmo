import { sql } from "drizzle-orm";
import type { Result } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { AnsweredFrom } from "../question.js";
import { DrizzleAgentStore } from "../store/index.js";
import { type ApprovePlanError, approvePlan } from "./approve-plan.js";
import { type DeclinePlanError, declinePlan } from "./cancel-coding-task.js";
import { type CodingTriggerSource, DrizzleCodingStore } from "./store/index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const codingStore = new DrizzleCodingStore();
const agentStore = new DrizzleAgentStore();
const owedEvents = new DrizzleOwedEventStore();
const wake = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

let owner: string;
let conversationId: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  ({ owner, conversationId } = await tx(async (trx) => {
    const user = await agentStore.createUser(trx);
    const profile = await agentStore
      .createProfile(trx, {
        userId: user.id,
        name: "work",
        basePrompt: "",
        model: "m",
        toolSet: [],
      })
      .then(expectOk);
    const conversation = await agentStore.createConversation(trx, {
      userId: user.id,
      profileId: profile.id,
      isPrivate: true,
    });
    return { owner: user.id, conversationId: conversation.id };
  }));
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const deps = (answeredFrom: AnsweredFrom = "chat") => ({
  runInTx: tx,
  codingStore,
  agentStore,
  owedEvents,
  relay: { wake },
  answeredFrom,
});

/** A conversation of the owner's that others can speak in. */
async function shareConversation(): Promise<void> {
  await db.execute(sql`UPDATE conversations SET is_private = false WHERE id = ${conversationId}`);
}

/** A task whose plan is written and, unless `parked` is false, waits for its approval. */
async function plannedTask({
  triggerSource,
  parked,
}: {
  triggerSource: CodingTriggerSource;
  parked: boolean;
}): Promise<string> {
  const token = "coding-task-start-t@run-1";
  return tx(async (trx) => {
    const repo = await codingStore
      .insertRepo(trx, {
        name: "cogmo",
        localPath: "/srv/cogmo",
        defaultBranch: "main",
        remoteUrl: "git@github.com:user/cogmo.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 1000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk);
    const { row } = await codingStore.insertOrRecoverTask(trx, {
      repoId: repo.id,
      goal: "g",
      triggerSource,
      ...(triggerSource === "user" ? { conversationId } : { triggerRef: "ref-1" }),
      backend: "claude",
      idempotencyKey: "key-1",
    });
    await codingStore.transitionTaskStatus(trx, row.id, "queued", "planning", { claim: token });
    await codingStore.setOwnedTaskFields(trx, row.id, token, { plan: "1. step" });
    if (parked) {
      await codingStore.transitionTaskStatus(trx, row.id, "planning", "awaiting_approval", {
        claimant: token,
      });
    }
    return row.id;
  });
}

const taskRow = async (taskId: string) =>
  expectDefined(await tx((trx) => codingStore.getTask(trx, taskId)), "task");

async function owed() {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 10 }));
  return due.flatMap((d) =>
    d.kind === "parsed" ? [{ id: d.row.eventId, body: d.row.event }] : [],
  );
}

describe("approvePlan", () => {
  it("stamps the plan and owes its event with the same stamp", async () => {
    const taskId = await plannedTask({ triggerSource: "user", parked: true });

    expectOk(await approvePlan(deps(), { taskId, userId: owner }));

    const { planApprovedAt } = await taskRow(taskId);
    expect(await owed()).toEqual([
      {
        id: `plan-approved-${taskId}`,
        body: expect.objectContaining({
          data: { taskId, approvedAt: planApprovedAt?.toISOString() },
        }),
      },
    ]);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("owes the event again with the first stamp on a repeat, and says so", async () => {
    const taskId = await plannedTask({ triggerSource: "user", parked: true });
    expectOk(await approvePlan(deps(), { taskId, userId: owner }));
    const first = await taskRow(taskId);
    // The relay deletes a row once its event went out.
    await tx(async (trx) => {
      const due = await owedEvents.listDue(trx, { afterId: null, limit: 10 });
      await owedEvents.settle(
        trx,
        due.flatMap((d) => (d.kind === "parsed" ? [d.row.id] : [])),
      );
    });

    const again = await approvePlan(deps(), { taskId, userId: owner });

    expect(again._unsafeUnwrapErr()).toEqual({ kind: "already_approved" });
    expect((await taskRow(taskId)).planApprovedAt).toEqual(first.planApprovedAt);
    expect(await owed()).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({
          data: { taskId, approvedAt: first.planApprovedAt?.toISOString() },
        }),
      }),
    ]);
  });

  it("refuses another user, who changes and owes nothing", async () => {
    const taskId = await plannedTask({ triggerSource: "user", parked: true });
    const other = await tx((trx) => agentStore.createUser(trx));

    const refused = await approvePlan(deps(), { taskId, userId: other.id });

    expect(refused._unsafeUnwrapErr()).toEqual({ kind: "not_owner" });
    expect((await taskRow(taskId)).planApprovedAt).toBeNull();
    expect(await owed()).toEqual([]);
  });

  it("refuses a task no conversation asked for", async () => {
    const taskId = await plannedTask({ triggerSource: "evolution", parked: true });
    const refused = await approvePlan(deps(), { taskId, userId: owner });
    expect(refused._unsafeUnwrapErr()).toEqual({ kind: "no_owner" });
  });

  it("refuses a plan that hasn't parked, and a cancelled task's", async () => {
    const taskId = await plannedTask({ triggerSource: "user", parked: false });
    const early = await approvePlan(deps(), { taskId, userId: owner });
    expect(early._unsafeUnwrapErr()).toEqual({ kind: "not_pending", status: "planning" });

    await tx((trx) => codingStore.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    const late = await approvePlan(deps(), { taskId, userId: owner });
    expect(late._unsafeUnwrapErr()).toEqual({ kind: "not_pending", status: "cancelled" });
    expect(await owed()).toEqual([]);
  });

  it("finds no task of an unknown id", async () => {
    const missing = await approvePlan(deps(), {
      taskId: "019d0000-0000-7000-8000-000000000001",
      userId: owner,
    });
    expect(missing._unsafeUnwrapErr()).toEqual({ kind: "not_found" });
  });
});

describe("declinePlan", () => {
  it("cancels the owner's task and refuses another user's", async () => {
    const taskId = await plannedTask({ triggerSource: "user", parked: true });
    const other = await tx((trx) => agentStore.createUser(trx));
    const reason = "user_requested_revisions" as const;

    const refused = await declinePlan(deps(), { taskId, userId: other.id, reason });
    expect(refused._unsafeUnwrapErr()).toEqual({ kind: "not_owner" });
    expect((await taskRow(taskId)).status).toBe("awaiting_approval");

    expectOk(await declinePlan(deps(), { taskId, userId: owner, reason }));
    expect(await taskRow(taskId)).toMatchObject({ status: "cancelled", failureReason: reason });
  });

  it.each(["chat", "page"] as const)(
    "ends no task before its plan waits for an answer, from the %s",
    async (from) => {
      const taskId = await plannedTask({ triggerSource: "user", parked: false });
      for (const reason of ["user_requested_revisions", "user_cancelled"] as const) {
        const early = await declinePlan(deps(from), { taskId, userId: owner, reason });
        expect(early._unsafeUnwrapErr()).toEqual({ kind: "not_waiting", status: "planning" });
      }
      expect((await taskRow(taskId)).status).toBe("planning");
    },
  );

  it("leaves a task whose plan is approved to run", async () => {
    const taskId = await plannedTask({ triggerSource: "user", parked: true });
    expectOk(await approvePlan(deps(), { taskId, userId: owner }));

    const late = await declinePlan(deps(), { taskId, userId: owner, reason: "user_cancelled" });

    expect(late._unsafeUnwrapErr()).toEqual({ kind: "already_approved" });
    expect((await taskRow(taskId)).status).toBe("awaiting_approval");
  });
});

describe("an answer from a conversation's page", () => {
  const APPROVE = "approve" as const;
  const DECLINES = ["user_requested_revisions", "user_cancelled"] as const;
  const answers = [APPROVE, ...DECLINES] as const;
  const answer = (
    from: AnsweredFrom,
    taskId: string,
    how: (typeof answers)[number],
  ): Promise<Result<void, ApprovePlanError | DeclinePlanError>> =>
    how === APPROVE
      ? approvePlan(deps(from), { taskId, userId: owner })
      : declinePlan(deps(from), { taskId, userId: owner, reason: how });

  it.each(answers)(
    "is refused where the page lists nothing, and changes nothing: %s",
    async (how) => {
      const taskId = await plannedTask({ triggerSource: "user", parked: true });
      await shareConversation();

      expect((await answer("page", taskId, how))._unsafeUnwrapErr()).toEqual({ kind: "not_owner" });

      expect(await taskRow(taskId)).toMatchObject({
        status: "awaiting_approval",
        planApprovedAt: null,
      });
      expect(await owed()).toEqual([]);
      // The chat the plan was posted to still takes the owner's answer.
      expectOk(await answer("chat", taskId, how));
    },
  );

  it.each(answers)("is taken in the owner's private conversation: %s", async (how) => {
    const taskId = await plannedTask({ triggerSource: "user", parked: true });
    expectOk(await answer("page", taskId, how));
  });
});
