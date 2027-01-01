import { describe, expect, it } from "vitest";
import { draftButtons, parseDraftCardTap } from "./draft-keyboard.js";

const DRAFT = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

describe("a draft card's buttons", () => {
  it("reads back every button it builds, within Telegram's 64 bytes", () => {
    const actions = ["approve", "retry", "abandon"] as const;
    const parkSeq = 999_999_999;

    const data = draftButtons({ draftId: DRAFT, parkSeq }, actions).map(({ code }) => code);
    expect(data.map(parseDraftCardTap)).toEqual(
      actions.map((action) => ({ draftId: DRAFT, parkSeq, action, whole: true })),
    );
    for (const each of data) expect(Buffer.byteLength(each)).toBeLessThanOrEqual(64);
  });

  it("reads an older card's button, whose text may have been cut", () => {
    expect(parseDraftCardTap(`draft:${DRAFT}:approve:2`)).toEqual({
      draftId: DRAFT,
      parkSeq: 2,
      action: "approve",
      whole: false,
    });
  });

  it.each([
    `draft3:${DRAFT}:approve:1`,
    `draft:${DRAFT}:approve`,
    `draft:${DRAFT}:deny:1`,
    `draft:${DRAFT}:approve:-1`,
    "draft:nope:approve:1",
  ])("reads %s as no tap", (data) => {
    expect(parseDraftCardTap(data)).toBeNull();
  });
});
