import { describe, expect, it, vi } from "vitest";
import { type AnswerQuestion, NOT_AUTHORIZED, type QuestionOutcome } from "../../agent/question.js";
import type { Transactor } from "../../db/index.js";
import { mockTransportStore } from "../../test/factories.js";
import { createQuestions } from "./questions.js";

const fakeRunInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const ANSWERED: QuestionOutcome = { toast: "Done", question: { kind: "replace", text: "Done." } };

function setup() {
  const transportStore = mockTransportStore();
  vi.mocked(transportStore.resolveUser).mockImplementation(async (_tx, channelId, handle) =>
    channelId === "ch-1" && handle === "tg-owner" ? { userId: "u-owner" } : undefined,
  );
  const pipe = vi.fn<AnswerQuestion>().mockResolvedValue(ANSWERED);
  const pipe2 = vi.fn<AnswerQuestion>().mockResolvedValue(ANSWERED);
  const questions = createQuestions({
    channelId: "ch-1",
    runInTx: fakeRunInTx,
    transportStore,
    answerers: new Map([
      ["pipe", pipe],
      ["pipe2", pipe2],
    ]),
  });
  return { questions, pipe, pipe2 };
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
