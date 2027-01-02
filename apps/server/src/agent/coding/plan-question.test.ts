/**
 * The answers to a plan's buttons. What each one checks and writes is
 * `approvePlan`'s and `declinePlan`'s, tested over real stores; here
 * it is which one a code runs, and what the owner is told.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { mockAgentStore } from "../../test/factories.js";
import { type AnswerSource, NOT_AUTHORIZED } from "../question.js";
import { planQuestion } from "./plan-keyboard.js";
import { planQuestions, waitingPlans } from "./plan-question.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";

const fakeRunInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const OWNER = "user-owner";

// Callback data as 4.1.0 posted it, written out: keyboards already in a chat
// carry these bytes.
const FROM: AnswerSource = { identityId: "identity-1", conversationId: null };
const APPROVE = `plan:${TASK_ID}:approve`;
const REVISE = `plan:${TASK_ID}:revise`;
const CANCEL = `plan:${TASK_ID}:cancel`;
const APPROVE_WHOLE = `plan2:${TASK_ID}:approve`;

const store = mock<CodingStore>();
const owedEvents = mock<Pick<OwedEventStore, "record">>();

const parked = (plan: string) =>
  mock<CodingTaskRow>({
    id: TASK_ID,
    conversationId: "conv-1",
    goal: "Fix foo",
    status: "awaiting_approval",
    plan,
    planApprovedAt: null,
  });

beforeEach(() => {
  store.getTask.mockResolvedValue(parked("1. Edit foo.ts"));
  store.approvePlanIfPending.mockResolvedValue({ kind: "approved", conversationId: "conv-1" });
  store.cancelTaskIfActive.mockResolvedValue({ kind: "cancelled", conversationId: "conv-1" });
  owedEvents.record.mockResolvedValue([]);
});

function answer(code: string, userId: string) {
  const questions = planQuestions({
    runInTx: fakeRunInTx,
    codingStore: store,
    agentStore: mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({ id: "conv-1", userId: OWNER }),
    }),
    owedEvents,
    answeredFrom: "chat",
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  });
  return expectDefined(questions.get(code.split(":")[0] ?? ""), "answerer")(code, userId, FROM);
}

const replaced = (text: string) => ({ toast: text, question: { kind: "replace", text } });

describe("a plan's buttons", () => {
  it.each([APPROVE, APPROVE_WHOLE])("Approve approves the plan: %s", async (code) => {
    expect(await answer(code, OWNER)).toEqual({
      toast: "Approved",
      question: { kind: "replace", text: "✅ Plan approved. Execution starting…" },
    });
    expect(owedEvents.record).toHaveBeenCalledTimes(1);
  });

  it("Cancel cancels the task", async () => {
    expect(await answer(CANCEL, OWNER)).toEqual({
      toast: "Cancelled",
      question: { kind: "replace", text: "❌ Plan cancelled." },
    });
    expect(store.cancelTaskIfActive).toHaveBeenCalledWith(
      expect.anything(),
      TASK_ID,
      "user_cancelled",
    );
  });

  it("Revise cancels the task and asks what to change", async () => {
    expect(await answer(REVISE, OWNER)).toEqual({
      toast: "Revising",
      question: {
        kind: "replace",
        text: "✏️ Plan revised — see follow-up.",
        followUp:
          "Tell me what you'd like changed about the plan, and I'll re-delegate with your feedback.",
      },
    });
    expect(store.cancelTaskIfActive).toHaveBeenCalledWith(
      expect.anything(),
      TASK_ID,
      "user_requested_revisions",
    );
  });

  it("says that a repeated Approve was already in, and owes its event again", async () => {
    const approvedAt = new Date("2026-09-23T09:00:00.000Z");
    store.approvePlanIfPending.mockResolvedValue({ kind: "already_approved", approvedAt });

    expect(await answer(APPROVE, OWNER)).toEqual(
      replaced("This plan was already approved — execution is in progress."),
    );
    expect(owedEvents.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), [
      expect.objectContaining({ data: { taskId: TASK_ID, approvedAt: approvedAt.toISOString() } }),
    ]);
  });

  it.each([REVISE, CANCEL])("ends no task whose plan is approved: %s", async (code) => {
    store.getTask.mockResolvedValue({
      ...parked("1. Edit foo.ts"),
      status: "executing",
      planApprovedAt: new Date(),
    });
    expect(await answer(code, OWNER)).toEqual(
      replaced("This plan was already approved — execution is in progress."),
    );
    expect(store.cancelTaskIfActive).not.toHaveBeenCalled();
  });

  it("says why a plan can't be approved, or a task cancelled, any more", async () => {
    store.approvePlanIfPending.mockResolvedValue({ kind: "not_pending", status: "cancelled" });
    store.cancelTaskIfActive.mockResolvedValue({ kind: "already_terminal", status: "failed" });

    expect(await answer(APPROVE, OWNER)).toEqual(
      replaced("This plan can't be approved (status: cancelled)."),
    );
    expect(await answer(CANCEL, OWNER)).toEqual(
      replaced("Task already finished (status: failed)."),
    );
    expect(owedEvents.record).not.toHaveBeenCalled();
  });

  it.each([APPROVE, REVISE, CANCEL])(
    "refuses another user, and leaves the owner their buttons: %s",
    async (code) => {
      expect(await answer(code, "user-other")).toEqual(NOT_AUTHORIZED);
      expect(store.approvePlanIfPending).not.toHaveBeenCalled();
      expect(store.cancelTaskIfActive).not.toHaveBeenCalled();
    },
  );

  it("answers for a task that is gone, or that no conversation asked for", async () => {
    store.getTask.mockResolvedValue(undefined);
    expect(await answer(APPROVE, OWNER)).toEqual(replaced("Task 019d0000… not found."));
    store.getTask.mockResolvedValue(mock<CodingTaskRow>({ id: TASK_ID, conversationId: null }));
    expect(await answer(CANCEL, OWNER)).toEqual(replaced("Operation not permitted."));
  });

  describe("under a plan of more than 4.1.0 showed", () => {
    const LONG = "x".repeat(3_501);
    beforeEach(() => {
      store.getTask.mockResolvedValue(parked(LONG));
    });

    it("approves nothing by an older Approve, and asks again with all of it", async () => {
      const text = "This plan was cut short here, so it wasn't approved. It follows in full.";
      expect(await answer(APPROVE, OWNER)).toEqual({
        toast: text,
        question: {
          kind: "ask",
          text,
          asked: {
            text: `The plan for "Fix foo":\n\n${LONG}`,
            buttons: expect.arrayContaining([{ label: "✅ Approve", code: APPROVE_WHOLE }]),
          },
        },
      });
      expect(store.approvePlanIfPending).not.toHaveBeenCalled();
      expect(owedEvents.record).not.toHaveBeenCalled();
    });

    it("approves by the Approve under all of it", async () => {
      expect((await answer(APPROVE_WHOLE, OWNER))?.toast).toBe("Approved");
    });

    it("cancels by an older Cancel", async () => {
      expect((await answer(CANCEL, OWNER))?.toast).toBe("Cancelled");
    });

    it("shows it to nobody but the owner", async () => {
      expect(await answer(APPROVE, "user-other")).toEqual(NOT_AUTHORIZED);
    });

    it("owes the event again for an older Approve that was already in", async () => {
      const approvedAt = new Date("2026-09-23T09:00:00.000Z");
      store.getTask.mockResolvedValue({ ...parked(LONG), planApprovedAt: approvedAt });
      store.approvePlanIfPending.mockResolvedValue({ kind: "already_approved", approvedAt });

      expect((await answer(APPROVE, OWNER))?.toast).toContain("already approved");
      expect(owedEvents.record).toHaveBeenCalledTimes(1);
    });
  });

  it("approves a plan that an older message showed whole, to its last character", async () => {
    store.getTask.mockResolvedValue(parked("x".repeat(3_500)));
    expect((await answer(APPROVE, OWNER))?.toast).toBe("Approved");
  });

  it("can't read a malformed code", async () => {
    expect(await answer(`plan2:${TASK_ID}:merge`, OWNER)).toBeNull();
  });
});

describe("waitingPlans", () => {
  it("asks about each plan that waits for the owner, whole, and about no other task's", async () => {
    const long = "x".repeat(9_000);
    store.listTasksForConversation.mockResolvedValue([
      parked(long),
      { ...parked("approved"), planApprovedAt: new Date() },
      { ...parked("cancelled"), status: "cancelled" },
      mock<CodingTaskRow>({ id: TASK_ID, status: "planning", plan: null, planApprovedAt: null }),
    ]);

    const asked = await waitingPlans({ codingStore: store })({ __mockTx: true } as never, "conv-1");

    expect(asked).toEqual([planQuestion({ taskId: TASK_ID, goal: "Fix foo" }, long)]);
    expect(store.listTasksForConversation).toHaveBeenCalledWith(expect.anything(), "conv-1");
  });
});
