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
const OTHER = {
  text: "The other plan",
  buttons: [{ label: "❌ Cancel", code: "plan2:t-2:cancel" }],
};
const button = (name: string) => page.getByRole("button", { name });

beforeEach(() => {
  vi.resetAllMocks();
  waiting.mockResolvedValue([PLAN]);
});

describe("Questions", () => {
  it("shows nothing while nothing waits", async () => {
    waiting.mockResolvedValue([]);
    const { container } = await render(<Questions conversationId="c-1" changes={0} />);
    await expect.poll(() => waiting.mock.calls).toEqual([[{ conversationId: "c-1" }]]);
    expect(container.textContent).toBe("");
  });

  it("shows a question at once when told the conversation changed", async () => {
    waiting.mockResolvedValue([]);
    const { rerender } = await render(<Questions conversationId="c-1" changes={0} />);
    await expect.poll(() => waiting.mock.calls.length).toBe(1);
    waiting.mockResolvedValue([PLAN]);
    await rerender(<Questions conversationId="c-1" changes={1} />);
    await expect.poll(() => waiting.mock.calls.length, { timeout: 2_000 }).toBe(2);
    await expect.element(button("✅ Approve"), { timeout: 2_000 }).toBeVisible();
  });

  it("shows a question whole over its buttons", async () => {
    const { container } = await render(<Questions conversationId="c-1" changes={0} />);
    await expect.element(button("✅ Approve")).toBeVisible();
    expect(container.querySelector("article p")?.textContent).toBe(PLAN.text);
  });

  it("shows each question that is decided elsewhere, with nothing to press", async () => {
    const elsewhere = (tool: string) => ({ text: `Run this for ${tool}`, buttons: [] });
    waiting.mockResolvedValue([elsewhere("a"), elsewhere("b")]);
    const { container } = await render(<Questions conversationId={null} changes={0} />);
    await expect.element(page.getByText("Run this for b")).toBeVisible();
    expect(container.querySelectorAll("article")).toHaveLength(2);
    expect(container.querySelector("button")).toBeNull();
  });

  it("sends the pressed button's code, says what it did and drops the answered question", async () => {
    answer.mockImplementation(async () => {
      waiting.mockResolvedValue([]);
      return {
        toast: "Revising",
        question: { kind: "replace", text: "Plan revised.", followUp: "What should change?" },
      };
    });
    await render(<Questions conversationId="c-1" changes={0} />);

    await button("✏️ Revise").click();

    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Plan revised. What should change?");
    await expect.element(button("✏️ Revise")).not.toBeInTheDocument();
    expect(answer.mock.calls).toEqual([[{ code: "plan2:t-1:revise" }]]);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("503"))],
    ["hangs", () => new Promise(() => {})],
    ["still lists it", () => Promise.resolve([PLAN, OTHER])],
  ])("drops the answered question, and no other, when the read after it %s", async (_how, next) => {
    waiting.mockResolvedValue([PLAN, OTHER]);
    answer.mockImplementation(async () => {
      waiting.mockImplementation(next);
      return { toast: "Approved", question: { kind: "replace", text: "Plan approved." } };
    });
    await render(<Questions conversationId="c-1" changes={0} />);

    await button("✅ Approve").click();

    await expect.element(page.getByText("Plan approved.")).toBeVisible();
    await expect.element(button("✅ Approve")).not.toBeInTheDocument();
    await expect.element(button("❌ Cancel")).toBeEnabled();
  });

  it("asks again when an answered question was gone and is listed anew", async () => {
    answer.mockImplementation(async () => {
      waiting.mockResolvedValue([]);
      return { toast: "Approved", question: { kind: "follow", text: "Approved." } };
    });
    const { rerender } = await render(<Questions conversationId="c-1" changes={0} />);
    await button("✅ Approve").click();
    await expect.element(button("✅ Approve")).not.toBeInTheDocument();
    await expect.poll(() => waiting.mock.calls.length).toBe(2);

    waiting.mockResolvedValue([PLAN]);
    await rerender(<Questions conversationId="c-1" changes={1} />);

    await expect.element(button("✅ Approve")).toBeVisible();
  });

  it("shows a read that comes back after the next one was sent", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const first = Promise.withResolvers<(typeof PLAN)[]>();
      waiting.mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}));
      await render(<Questions conversationId="c-1" changes={0} />);
      vi.advanceTimersByTime(10_000);
      await expect.poll(() => waiting.mock.calls.length).toBe(2);
      first.resolve([PLAN]);
      await expect.element(button("✅ Approve")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the question when the answer was refused or its request failed", async () => {
    answer.mockResolvedValueOnce({ toast: "Not yours.", question: { kind: "keep" } });
    answer.mockRejectedValueOnce(new Error("offline"));
    await render(<Questions conversationId="c-1" changes={0} />);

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
      await render(<Questions conversationId="c-1" changes={0} />);
      await expect.poll(() => waiting.mock.calls.length).toBe(1);
      waiting.mockResolvedValue([PLAN]);
      vi.advanceTimersByTime(10_000);
      await expect.element(button("✅ Approve")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
});
