import { describe, expect, it } from "vitest";
import { buildDraftCardKeyboard, parseDraftCardTap } from "./draft-keyboard.js";

const DRAFT = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

describe("the draft card's keyboard", () => {
  it("reads back every button it builds, within Telegram's 64 bytes", () => {
    const actions = ["approve", "retry", "abandon"] as const;
    const parkSeq = 999_999_999;

    const [row = []] = buildDraftCardKeyboard({ draftId: DRAFT, parkSeq }, actions).inline_keyboard;

    const data = row.map((button) => button.callback_data);
    expect(data.map(parseDraftCardTap)).toEqual(
      actions.map((action) => ({ draftId: DRAFT, parkSeq, action })),
    );
    for (const each of data) expect(Buffer.byteLength(each)).toBeLessThanOrEqual(64);
  });

  it.each([
    `draft:${DRAFT}:approve`,
    `draft:${DRAFT}:deny:1`,
    `draft:${DRAFT}:approve:-1`,
    "draft:nope:approve:1",
  ])("reads %s as no tap", (data) => {
    expect(parseDraftCardTap(data)).toBeNull();
  });
});
