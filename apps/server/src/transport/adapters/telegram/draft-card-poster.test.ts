import { describe, expect, it, vi } from "vitest";
import { SPEC_PERMISSIONS_MAX_CHARS } from "../../../skills/draft/spec-permissions.js";
import { skillDraftBlockedReason } from "../../../skills/store/schema.js";
import { expectDefined } from "../../../test/assertions.js";
import { skillSpec } from "../../../test/skill-drafts.js";
import type { ChannelAction } from "../../types.js";
import { postDraftCardMessage } from "./draft-card-poster.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";

type Card = Extract<ChannelAction, { kind: "post_skill_draft_card" }>["card"];
type Stuck = Extract<Card, { kind: "stuck" }>;

const DRAFT = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

const action = (card: Card) => ({
  kind: "post_skill_draft_card" as const,
  platformAddress: "42",
  draftId: DRAFT,
  parkSeq: 3,
  skillName: "tide-times",
  card,
});

/** Post `card` and return its text and the actions its buttons carry. */
async function posted(card: Card) {
  const sendMessage = vi.fn<Parameters<typeof postDraftCardMessage>[0]["sendMessage"]>();
  expect(await postDraftCardMessage({ action: action(card), sendMessage })).toBe("posted");
  const [chatId, text, opts] = expectDefined(sendMessage.mock.calls[0], "send");
  expect(chatId).toBe(42);
  expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
  return {
    text,
    buttons: opts.reply_markup.inline_keyboard.flat().map((button) => button.callback_data),
  };
}

const stuck = (over: Partial<Stuck>): Stuck => ({
  kind: "stuck",
  reason: "internal",
  findings: [],
  taskFailure: null,
  canRetry: true,
  ...over,
});

describe("the spec card", () => {
  it("shows what the skill does and may touch, with Approve and Abandon", async () => {
    const { text, buttons } = await posted({
      kind: "spec",
      spec: skillSpec(),
      permissions: ["Hosts: api.example.com"],
    });

    expect(text).toBe(
      [
        "📝 New skill: tide-times",
        "Reads the tide table of a port.",
        "",
        "Fetch the table and return today's high water.",
        "",
        "Inputs:",
        "• port (text, optional): The port's name",
        "Outputs:",
        "• high_water (time): Next high water",
        "Examples:",
        '• {"port":"Dover"} → The time of the next high water at Dover.',
        "",
        "What it may touch:",
        "Hosts: api.example.com",
        "",
        "Approve has it written. To change something, say what.",
      ].join("\n"),
    );
    expect(buttons).toEqual([`draft:${DRAFT}:approve:3`, `draft:${DRAFT}:abandon:3`]);
  });

  it("cuts long prose, never the permissions", async () => {
    const permissions = [`Hosts: ${"h".repeat(SPEC_PERMISSIONS_MAX_CHARS - 7)}`];
    const spec = { ...skillSpec(), behaviour: "b".repeat(4_000) };

    const { text } = await posted({ kind: "spec", spec, permissions });

    expect(text).toContain(`\n${permissions[0]}\n`);
    expect(text).not.toContain("Examples:");
  });
});

describe("the stuck card", () => {
  it.each(skillDraftBlockedReason.enumValues)("says what to do about %s", async (reason) => {
    const { text } = await posted(stuck({ reason }));
    expect(text).toMatch(/^⏸️ Skill tide-times: .*(Retry|Abandon)/s);
  });

  it("quotes the findings of refused code, cut to fit", async () => {
    const findings = ["tests: 2 failed", ...Array.from({ length: 90 }, () => "x".repeat(200))];
    const { text } = await posted(stuck({ reason: "checks_refused", findings }));
    expect(text).toContain("tests: 2 failed");
    expect(text).toMatch(/Retry has the author fix this\.$/);
  });

  it("keeps the end of a command's output, which says what failed", async () => {
    const findings = [`${"x".repeat(5_000)}\nAssertionError: high water`];
    const { text } = await posted(stuck({ reason: "checks_refused", findings }));
    expect(text).toContain("AssertionError: high water\n\nRetry has the author fix this.");
    expect(text.length).toBeLessThanOrEqual(4_096);
  });

  it("quotes how the task failed, cut to fit", async () => {
    const { text } = await posted(
      stuck({
        reason: "task_failed",
        taskFailure: { reason: "install_failed", detail: "d".repeat(9_000) },
      }),
    );
    expect(text).toContain("ddd");
    expect(text).toMatch(/Retry starts another try from what is written\.$/);
  });

  it("offers Retry only where it can help", async () => {
    expect((await posted(stuck({}))).buttons).toEqual([
      `draft:${DRAFT}:retry:3`,
      `draft:${DRAFT}:abandon:3`,
    ]);
    const exists = await posted(stuck({ reason: "skill_exists", canRetry: false }));
    expect(exists.buttons).toEqual([`draft:${DRAFT}:abandon:3`]);
  });
});

it("reports a failed send", async () => {
  const sendMessage = () => Promise.reject(new Error("429"));
  expect(await postDraftCardMessage({ action: action(stuck({})), sendMessage })).toBe(
    "post_failed",
  );
});
