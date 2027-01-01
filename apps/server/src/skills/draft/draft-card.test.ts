import { describe, expect, it } from "vitest";
import type { Question } from "../../agent/question.js";
import { skillSpec } from "../../test/skill-drafts.js";
import { skillDraftBlockedReason } from "../store/schema.js";
import { mayHaveBeenCut, type StuckDraft, specCard, stuckCard } from "./draft-card.js";
import { specPermissions } from "./spec-permissions.js";

const DRAFT = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const PARK = { draftId: DRAFT, parkSeq: 3, skillName: "tide-times" };

const shown = ({ text, buttons }: Question) => ({ text, buttons: buttons.map((b) => b.code) });

const stuck = (over: Partial<StuckDraft>): StuckDraft => ({
  reason: "internal",
  findings: [],
  taskFailure: null,
  canRetry: true,
  ...over,
});

describe("the spec card", () => {
  it("shows what the skill does and may touch, with Approve and Abandon", () => {
    const { text, buttons } = shown(specCard(PARK, skillSpec(), ["Hosts: api.example.com"]));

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
    expect(buttons).toEqual([`draft2:${DRAFT}:approve:3`, `draft2:${DRAFT}:abandon:3`]);
  });

  it("leaves out nothing of a long spec", () => {
    const spec = { ...skillSpec(), behaviour: "b".repeat(8_000) };
    const { text } = shown(specCard(PARK, spec, ["Hosts: none"]));
    expect(text).toContain(`\n${spec.behaviour}\n`);
    expect(text).toContain("Examples:");
  });
});

describe("mayHaveBeenCut", () => {
  it("is of a spec that could pass one message with its permissions at their longest", () => {
    const of = (chars: number) => ({ ...skillSpec(), behaviour: "b".repeat(chars) });
    const whole = (chars: number) =>
      [true, false].map((proxied) => {
        const spec = of(chars);
        const permissions = specPermissions(spec.manifest, { proxied, stored: new Set() });
        return specCard(PARK, spec, permissions).text.length;
      });
    const room = 4_096 - Math.max(...whole(0));
    expect(mayHaveBeenCut("tide-times", of(room))).toBe(false);
    expect(mayHaveBeenCut("tide-times", of(room + 1))).toBe(true);
  });
});

describe("the stuck card", () => {
  it.each(skillDraftBlockedReason.enumValues)("says what to do about %s", (reason) => {
    const { text } = shown(stuckCard(PARK, stuck({ reason })));
    expect(text).toMatch(/^⏸️ Skill tide-times: .*(Retry|Abandon)/s);
  });

  it("quotes the findings of refused code, cut to fit", () => {
    const findings = ["tests: 2 failed", ...Array.from({ length: 90 }, () => "x".repeat(200))];
    const { text } = shown(stuckCard(PARK, stuck({ reason: "checks_refused", findings })));
    expect(text).toContain("tests: 2 failed");
    expect(text).toMatch(/Retry has the author fix this\.$/);
  });

  it("keeps the end of a command's output, which says what failed", () => {
    const findings = [`${"x".repeat(5_000)}\nAssertionError: high water`];
    const { text } = shown(stuckCard(PARK, stuck({ reason: "checks_refused", findings })));
    expect(text).toContain("AssertionError: high water\n\nRetry has the author fix this.");
    expect(text.length).toBeLessThanOrEqual(4_096);
  });

  it("quotes how the task failed, cut to fit", () => {
    const { text } = shown(
      stuckCard(
        PARK,
        stuck({
          reason: "task_failed",
          taskFailure: { reason: "install_failed", detail: "d".repeat(9_000) },
        }),
      ),
    );
    expect(text).toContain("ddd");
    expect(text).toMatch(/Retry starts another try from what is written\.$/);
  });

  it("offers Retry only where it can help", () => {
    expect(shown(stuckCard(PARK, stuck({}))).buttons).toEqual([
      `draft2:${DRAFT}:retry:3`,
      `draft2:${DRAFT}:abandon:3`,
    ]);
    const exists = shown(stuckCard(PARK, stuck({ reason: "skill_exists", canRetry: false })));
    expect(exists.buttons).toEqual([`draft2:${DRAFT}:abandon:3`]);
  });
});
