/**
 * A pipeline owner's taps. Who owns the pipeline, the gate token against the
 * gate the run is parked on, the version shown, and the emitted decision are
 * the contracts; the stores and the publisher are mocked.
 */

import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { mockAgentStore } from "../../test/factories.js";
import { type AnsweredFrom, type AnswerSource, NOT_AUTHORIZED } from "../question.js";
import { activationRequest } from "./activation-request.js";
import { activationQuestions, gateQuestions } from "./pipeline-questions.js";
import type {
  PipelineRunRow,
  PipelineRunStatus,
  PipelineRunStore,
  PipelineRunWithDefinition,
  PipelineStore,
} from "./store/index.js";
import { PLAN_GATE, parkedAt, pipelineRunRow, validPipelineDefinition } from "./test-fixtures.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const OWNER_ID = "019d0000-0000-7000-8000-000000000001";
const OTHER_ID = "019d0000-0000-7000-8000-000000000002";
const RUN_ID = "019d0000-0000-7000-8000-0000000000aa";

// Callback data as 4.1.0 posted it for the plan gate of RUN_ID, written out:
// keyboards already in a chat carry these bytes.
const FROM: AnswerSource = { identityId: "identity-1", conversationId: null };
const APPROVE = `pipe2:${RUN_ID}:approve:c4762cd0`;
const CANCEL = `pipe2:${RUN_ID}:cancel:c4762cd0`;
/** The same gate's Approve, under its whole text. */
const APPROVE_WHOLE = `pipe3:${RUN_ID}:approve:c4762cd0`;
const APPROVE_BY_SLUG = `pipe:${RUN_ID}:approve:2e18a2f5`;

function loaded(overrides: Partial<PipelineRunRow> = {}): PipelineRunWithDefinition {
  return {
    run: pipelineRunRow({ ...parkedAt(PLAN_GATE, 0), id: RUN_ID, ...overrides }),
    definition: {
      id: "019d0000-0000-7000-8000-0000000000dd",
      userId: OWNER_ID,
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: validPipelineDefinition(),
      active: true,
      createdAt: new Date("2026-09-12T00:00:00Z"),
    },
  };
}

function setup(
  found: PipelineRunWithDefinition = loaded(),
  { answeredFrom, isPrivate }: { answeredFrom: AnsweredFrom; isPrivate: boolean } = {
    answeredFrom: "chat",
    isPrivate: false,
  },
) {
  const runStore = mock<PipelineRunStore>();
  runStore.getRunWithDefinition.mockResolvedValue(found);
  const store = mock<PipelineStore>();
  const send = vi.fn().mockResolvedValue(undefined);
  const agentStore = mockAgentStore({
    getConversation: vi.fn().mockResolvedValue({ userId: OWNER_ID, isPrivate }),
  });
  const questions = new Map([
    ...gateQuestions({
      runInTx: fakeRunInTx,
      publisher: { send },
      runStore,
      agentStore,
      answeredFrom,
    }),
    ...activationQuestions({ runInTx: fakeRunInTx, store }),
  ]);
  const answer = (code: string, userId: string) =>
    expectDefined(questions.get(code.split(":")[0] ?? ""), "answerer")(code, userId, FROM);
  return { answer, send, store, runStore };
}

describe("a gate's buttons", () => {
  it.each([
    [
      APPROVE,
      "approved",
      "Approved",
      '✅ Approval sent for checkpoint "plan-gate" of pipeline "issue-to-pr".',
    ],
    [
      CANCEL,
      "cancelled",
      "Cancelling",
      '❌ Cancellation sent for checkpoint "plan-gate" of pipeline "issue-to-pr".',
    ],
    [
      APPROVE_WHOLE,
      "approved",
      "Approved",
      '✅ Approval sent for checkpoint "plan-gate" of pipeline "issue-to-pr".',
    ],
    [
      APPROVE_BY_SLUG,
      "approved",
      "Approved",
      '✅ Approval sent for checkpoint "plan-gate" of pipeline "issue-to-pr".',
    ],
  ])("%s by the owner sends %s for the parked gate", async (code, decision, toast, text) => {
    const { answer, send } = setup();

    expect(await answer(code, OWNER_ID)).toEqual({ toast, question: { kind: "replace", text } });

    // Keyed on the gate and the decision: a tap racing the gate's timeout, or
    // the other button, is a different event and still reaches the resolver,
    // whose conditional transition picks the winner. A repeated tap is the same one.
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "pipeline/gate.resolved",
        id: `pipeline-gate-resolved-${RUN_ID}:1:0-${decision}`,
        data: { runId: RUN_ID, gateKey: `${RUN_ID}:1:0`, decision },
      }),
    );
  });

  it("refuses a slug-form button of an earlier gate whose stage is named for the current index", async () => {
    // The earlier gate is named "1", and the run is parked at index 1.
    const { answer, send } = setup();

    expect(await answer(`pipe:${RUN_ID}:approve:c4762cd0`, OWNER_ID)).toMatchObject({
      toast: "This button is from an earlier checkpoint. Use the buttons on the latest one.",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a button from an earlier gate of the same run", async () => {
    const { answer, send } = setup(loaded(parkedAt({ id: "sign-off", index: 2 }, 0)));

    expect(await answer(APPROVE, OWNER_ID)).toMatchObject({
      toast: "This button is from an earlier checkpoint. Use the buttons on the latest one.",
      question: { kind: "replace" },
    });
    expect(send).not.toHaveBeenCalled();
  });

  it.each<[PipelineRunStatus, string]>([
    ["running", "This checkpoint was already decided, and the pipeline has moved on."],
    ["queued", "This checkpoint was already decided, and the pipeline has moved on."],
    ["waiting_event", "This checkpoint was already decided, and the pipeline has moved on."],
    ["completed", "This pipeline run has already finished."],
    ["cancelled", "This pipeline run was cancelled."],
    ["failed", "This pipeline run stopped after a failure."],
  ])("says why a tap on a run that is %s decides nothing", async (status, text) => {
    const { answer, send } = setup(loaded({ status }));

    expect(await answer(APPROVE, OWNER_ID)).toEqual({
      toast: text,
      question: { kind: "replace", text },
    });
    expect(send).not.toHaveBeenCalled();
  });

  describe("whose text passes what one message held", () => {
    function long() {
      const at = loaded();
      const gate = expectDefined(at.definition.compiled.stages[PLAN_GATE.index], "gate");
      gate.instructions = "x".repeat(4_000);
      at.definition.name = "p".repeat(64);
      return setup(at);
    }

    it.each([APPROVE, APPROVE_BY_SLUG])("asks again, whole, for an older %s", async (code) => {
      const { answer, send } = long();

      const { question } = expectDefined(await answer(code, OWNER_ID), "outcome");

      expect(send).not.toHaveBeenCalled();
      expect(question).toMatchObject({
        kind: "ask",
        asked: { text: expect.stringContaining("x".repeat(4_000)) },
      });
      const again = question.kind === "ask" ? question.asked.buttons[0]?.code : undefined;
      expect(again).toBe(APPROVE_WHOLE);
    });

    it("takes the Approve under its whole text, and an older Cancel", async () => {
      const { answer, send } = long();
      expect(await answer(APPROVE_WHOLE, OWNER_ID)).toMatchObject({ toast: "Approved" });
      expect(await answer(CANCEL, OWNER_ID)).toMatchObject({ toast: "Cancelling" });
      expect(send).toHaveBeenCalledTimes(2);
    });

    it("asks nobody but the owner", async () => {
      expect(await long().answer(APPROVE, OTHER_ID)).toEqual(NOT_AUTHORIZED);
    });
  });

  it("refuses another user, and leaves the owner their buttons", async () => {
    const { answer, send } = setup();

    expect(await answer(APPROVE, OTHER_ID)).toEqual(NOT_AUTHORIZED);
    expect(NOT_AUTHORIZED.question).toEqual({ kind: "keep" });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([APPROVE_WHOLE, CANCEL])(
    "takes %s from the run's page only where the page lists it",
    async (code) => {
      const shared = setup(loaded(), { answeredFrom: "page", isPrivate: false });
      expect(await shared.answer(code, OWNER_ID)).toEqual(NOT_AUTHORIZED);
      expect(shared.send).not.toHaveBeenCalled();

      const own = setup(loaded(), { answeredFrom: "page", isPrivate: true });
      expect(await own.answer(code, OTHER_ID)).toEqual(NOT_AUTHORIZED);
      expect(own.send).not.toHaveBeenCalled();
      await own.answer(code, OWNER_ID);
      expect(own.send).toHaveBeenCalledTimes(1);
    },
  );

  it("says that a run is gone", async () => {
    const { answer, runStore } = setup();
    runStore.getRunWithDefinition.mockResolvedValue(undefined);
    const text = 'No pipeline run with id "019d0000…".';

    expect(await answer(CANCEL, OWNER_ID)).toEqual({
      toast: text,
      question: { kind: "replace", text },
    });
  });

  it("can't read a malformed code", async () => {
    const { answer, runStore } = setup();

    expect(await answer(`pipe2:${RUN_ID}:revise:c4762cd0`, OWNER_ID)).toBeNull();
    expect(runStore.getRunWithDefinition).not.toHaveBeenCalled();
  });
});

describe("the Activate button", () => {
  const row = { ...loaded().definition, active: false };
  const { definitionId, token } = activationRequest(row, { latestVersion: 1, activeVersion: null });
  const ACTIVATE = `pipeact:${definitionId}:${token}`;

  function shown() {
    const s = setup();
    s.store.getDefinition.mockResolvedValue(row);
    s.store.getDefinitionByName.mockResolvedValue(row);
    s.store.activateDefinition.mockResolvedValue({
      kind: "activated",
      name: row.name,
      version: row.version,
    });
    return s;
  }

  it("activates the version the owner was shown, and says so under the preview", async () => {
    const { answer, store } = shown();
    const text = '✅ Pipeline "issue-to-pr" version 1 is active.';

    expect(await answer(ACTIVATE, OWNER_ID)).toEqual({
      toast: text,
      question: { kind: "follow", text },
    });
    expect(store.activateDefinition).toHaveBeenCalledWith(FAKE_TX, OWNER_ID, definitionId);
  });

  it.each([
    ["another user's pipeline as gone", ACTIVATE, OTHER_ID, "This pipeline no longer exists."],
    [
      "an outdated preview",
      `pipeact:${definitionId}:${"0".repeat(16)}`,
      OWNER_ID,
      'This preview of pipeline "issue-to-pr" is out of date, so nothing was activated. Ask for it again.',
    ],
  ])("answers %s and activates nothing", async (_what, code, userId, text) => {
    const { answer, store } = shown();

    expect(await answer(code, userId)).toEqual({ toast: text, question: { kind: "follow", text } });
    expect(store.activateDefinition).not.toHaveBeenCalled();
  });

  it("can't read a malformed code", async () => {
    expect(await shown().answer(`pipeact:${definitionId}:0123`, OWNER_ID)).toBeNull();
  });
});
