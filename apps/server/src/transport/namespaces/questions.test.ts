import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import {
  type AnswerQuestion,
  NOT_AUTHORIZED,
  type QuestionOutcome,
  type WaitingQuestions,
} from "../../agent/question.js";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import { createQuestions } from "./questions.js";

const fakeRunInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const ANSWERED: QuestionOutcome = { toast: "Done", question: { kind: "replace", text: "Done." } };

const asked = (text: string) => ({ text, buttons: [] });
const conversation = (userId: string, isPrivate: boolean) =>
  mock<NonNullable<Awaited<ReturnType<AgentStore["getConversation"]>>>>({ userId, isPrivate });
const CONVERSATIONS: Record<string, ReturnType<typeof conversation>> = {
  own: conversation("u-owner", true),
  group: conversation("u-owner", false),
  other: conversation("u-other", true),
};

function setup() {
  const transportStore = mockTransportStore();
  vi.mocked(transportStore.resolveUser).mockImplementation(async (_tx, channelId, handle) =>
    channelId === "ch-1" && handle === "tg-owner" ? { userId: "u-owner" } : undefined,
  );
  const pipe = vi.fn<AnswerQuestion>().mockResolvedValue(ANSWERED);
  const pipe2 = vi.fn<AnswerQuestion>().mockResolvedValue(ANSWERED);
  const plans = vi.fn<WaitingQuestions>().mockResolvedValue([asked("plan")]);
  const gates = vi.fn<WaitingQuestions>().mockResolvedValue([asked("gate")]);
  const questions = createQuestions({
    channelId: "ch-1",
    runInTx: fakeRunInTx,
    transportStore,
    agentStore: mockAgentStore({
      getConversation: vi.fn(async (_tx, id) => CONVERSATIONS[id]),
    }),
    waiting: [plans, gates],
    answerers: new Map([
      ["pipe", pipe],
      ["pipe2", pipe2],
    ]),
  });
  return { questions, pipe, pipe2, plans };
}

describe("questions.answer", () => {
  it("hands the whole code and the tapper's user to the feature its prefix names", async () => {
    const { questions, pipe, pipe2 } = setup();

    expect(await questions.answer("pipe2:run:approve", "tg-owner")).toEqual(ANSWERED);

    expect(pipe2).toHaveBeenCalledExactlyOnceWith("pipe2:run:approve", "u-owner");
    expect(pipe).not.toHaveBeenCalled();
  });

  it("refuses a sender the channel doesn't know before any feature reads the code", async () => {
    const { questions, pipe } = setup();

    expect(await questions.answer("pipe:run:approve", "tg-stranger")).toEqual(NOT_AUTHORIZED);
    expect(pipe).not.toHaveBeenCalled();
  });

  it.each(["pip:run", "constructor:x", "pipe", "", "gone:1"])(
    "says %j is out of date when no feature reads it, and keeps the message",
    async (code) => {
      const { questions, pipe, pipe2 } = setup();
      pipe.mockResolvedValue(null);

      expect(await questions.answer(code, "tg-owner")).toEqual({
        toast: expect.stringContaining("out of date"),
        question: { kind: "keep" },
      });
      expect(pipe2).not.toHaveBeenCalled();
    },
  );
});

describe("questions.waiting", () => {
  it("lists what each feature waits for in the sender's own conversation", async () => {
    const { questions, plans } = setup();
    expect(await questions.waiting("tg-owner", "own")).toEqual(ok([asked("plan"), asked("gate")]));
    expect(plans).toHaveBeenCalledExactlyOnceWith(expect.anything(), "own");
  });

  it.each([
    ["tg-stranger", "own", "identity_rejected"],
    ["tg-owner", "other", "access_denied"],
    ["tg-owner", "group", "access_denied"],
    ["tg-owner", "gone", "conversation_not_found"],
  ])("reads nothing for %s in the conversation %j", async (handle, id, code) => {
    const { questions, plans } = setup();
    expect((await questions.waiting(handle, id))._unsafeUnwrapErr()).toMatchObject({ code });
    expect(plans).not.toHaveBeenCalled();
  });
});
