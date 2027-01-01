import { beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const waiting = vi.hoisted(() => vi.fn());
const answer = vi.hoisted(() => vi.fn());

vi.mock("../orpc.js", () => ({ api: { questions: { waiting, answer } } }));

import { Questions } from "./Questions.js";

const PLAN = {
  text: `The plan:\n\n1. ${"x".repeat(9_000)} END`,
  buttons: [
    { label: "✅ Approve", code: "plan2:t-1:approve" },
    { label: "✏️ Revise", code: "plan2:t-1:revise" },
  ],
};
const button = (name: string) => page.getByRole("button", { name });

beforeEach(() => {
  vi.resetAllMocks();
  waiting.mockResolvedValue([PLAN]);
});

describe("Questions", () => {
  it("shows nothing while nothing waits", async () => {
    waiting.mockResolvedValue([]);
    const { container } = await render(<Questions conversationId="c-1" />);
    await expect.poll(() => waiting.mock.calls).toEqual([[{ conversationId: "c-1" }]]);
    expect(container.textContent).toBe("");
  });

  it("shows a question whole over its buttons", async () => {
    const { container } = await render(<Questions conversationId="c-1" />);
    await expect.element(button("✅ Approve")).toBeVisible();
    expect(container.querySelector("article p")?.textContent).toBe(PLAN.text);
  });

  it("sends the pressed button's code, says what it did and drops the answered question", async () => {
    answer.mockImplementation(async () => {
      waiting.mockResolvedValue([]);
      return {
        toast: "Revising",
        question: { kind: "replace", text: "Plan revised.", followUp: "What should change?" },
      };
    });
    await render(<Questions conversationId="c-1" />);

    await button("✏️ Revise").click();

    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Plan revised. What should change?");
    await expect.element(button("✏️ Revise")).not.toBeInTheDocument();
    expect(answer.mock.calls).toEqual([[{ code: "plan2:t-1:revise" }]]);
  });

  it("keeps the question when the answer was refused or its request failed", async () => {
    answer.mockResolvedValueOnce({ toast: "Not yours.", question: { kind: "keep" } });
    answer.mockRejectedValueOnce(new Error("offline"));
    await render(<Questions conversationId="c-1" />);

    await button("✅ Approve").click();
    await expect.element(page.getByText("Not yours.")).toBeVisible();
    await expect.element(button("✅ Approve")).toBeEnabled();

    await button("✅ Approve").click();
    await expect.element(page.getByText(/Couldn't tell whether your answer arrived/)).toBeVisible();
    await expect.element(button("✅ Approve")).toBeEnabled();
  });

  it("finds a question asked while the chat is open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      waiting.mockResolvedValue([]);
      await render(<Questions conversationId="c-1" />);
      await expect.poll(() => waiting.mock.calls.length).toBe(1);
      waiting.mockResolvedValue([PLAN]);
      vi.advanceTimersByTime(10_000);
      await expect.element(button("✅ Approve")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
});
