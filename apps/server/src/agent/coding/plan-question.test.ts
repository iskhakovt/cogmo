/**
 * The answers to a plan's buttons. What each one checks and writes is
 * `approvePlan`'s and `cancelOwnCodingTask`'s, tested over real stores; here
 * it is which one a code runs, and what the owner is told.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { mockAgentStore } from "../../test/factories.js";
import { NOT_AUTHORIZED } from "../question.js";
import { planQuestion } from "./plan-question.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";

const fakeRunInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const OWNER = "user-owner";

// Callback data as 4.1.0 posted it, written out: keyboards already in a chat
// carry these bytes.
const APPROVE = `plan:${TASK_ID}:approve`;
const REVISE = `plan:${TASK_ID}:revise`;
const CANCEL = `plan:${TASK_ID}:cancel`;

const store = mock<CodingStore>();
const owedEvents = mock<Pick<OwedEventStore, "record">>();

beforeEach(() => {
  store.getTask.mockResolvedValue(mock<CodingTaskRow>({ id: TASK_ID, conversationId: "conv-1" }));
  store.approvePlanIfPending.mockResolvedValue({ kind: "approved", conversationId: "conv-1" });
  store.cancelTaskIfActive.mockResolvedValue({ kind: "cancelled", conversationId: "conv-1" });
  owedEvents.record.mockResolvedValue([]);
});

function answer(code: string, userId: string) {
  const questions = planQuestion({
    runInTx: fakeRunInTx,
    codingStore: store,
    agentStore: mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({ id: "conv-1", userId: OWNER }),
    }),
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  });
  return expectDefined(questions.get("plan"), "answerer")(code, userId);
}

const replaced = (text: string) => ({ toast: text, question: { kind: "replace", text } });

describe("a plan's buttons", () => {
  it("Approve approves the plan", async () => {
    expect(await answer(APPROVE, OWNER)).toEqual({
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
    store.getTask.mockResolvedValueOnce(undefined);
    expect(await answer(APPROVE, OWNER)).toEqual(replaced("Task 019d0000… not found."));
    store.getTask.mockResolvedValueOnce(mock<CodingTaskRow>({ id: TASK_ID, conversationId: null }));
    expect(await answer(CANCEL, OWNER)).toEqual(replaced("Operation not permitted."));
  });

  it("can't read a malformed code", async () => {
    expect(await answer(`plan:${TASK_ID}:merge`, OWNER)).toBeNull();
  });
});
