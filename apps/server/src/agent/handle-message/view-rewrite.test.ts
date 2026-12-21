import { describe, expect, it } from "vitest";
import type { Message } from "../../llm/types.js";
import { formatSummaryMessage, truncationMarker } from "../context.js";
import { applyViewRewrite, viewRewriteOf } from "./view-rewrite.js";

const ROWS: Message[] = [
  { role: "user", content: "question 1" },
  { role: "assistant", content: "answer 1" },
  { role: "user", content: "question 2" },
];
const IDS = ["m1", "m2", "m3"];

describe("viewRewriteOf", () => {
  it("records nothing for a view compaction left unchanged", () => {
    expect(viewRewriteOf({ rewrite: null, messageIds: IDS, storedSummary: null })).toBeNull();
  });

  it("records nothing for a view led by the summary the turn stored with the same text", () => {
    expect(
      viewRewriteOf({
        rewrite: { summary: "s", keptFrom: 1 },
        messageIds: IDS,
        storedSummary: "s",
      }),
    ).toBeNull();
  });

  it("records the summary and the first kept row when the stored text differs", () => {
    expect(
      viewRewriteOf({
        rewrite: { summary: "s", keptFrom: 1 },
        messageIds: IDS,
        storedSummary: "another",
      }),
    ).toEqual({ summary: "s", keptFromMessageId: "m2" });
  });

  it("throws for a kept position no row backs", () => {
    expect(() =>
      viewRewriteOf({
        rewrite: { summary: null, keptFrom: 0 },
        messageIds: [null, ...IDS],
        storedSummary: null,
      }),
    ).toThrow("no row backs");
  });
});

describe("applyViewRewrite", () => {
  it("returns a copy of the rows without a rewrite", () => {
    const view = applyViewRewrite(ROWS, IDS, null);
    expect(view).toEqual(ROWS);
    expect(view).not.toBe(ROWS);
  });

  it("leads the kept rows with the recorded summary", () => {
    expect(applyViewRewrite(ROWS, IDS, { summary: "s", keptFromMessageId: "m3" })).toEqual([
      formatSummaryMessage("s"),
      ROWS[2],
    ]);
  });

  it("leads a cut that keeps an assistant row first with the truncation marker", () => {
    expect(applyViewRewrite(ROWS, IDS, { summary: null, keptFromMessageId: "m2" })).toEqual([
      truncationMarker(),
      ROWS[1],
      ROWS[2],
    ]);
  });

  it("keeps a cut that starts at a user row as it is", () => {
    expect(applyViewRewrite(ROWS, IDS, { summary: null, keptFromMessageId: "m3" })).toEqual([
      ROWS[2],
    ]);
  });

  it("throws when the pinned rows lack the first kept row", () => {
    expect(() => applyViewRewrite(ROWS, IDS, { summary: null, keptFromMessageId: "gone" })).toThrow(
      "no row gone",
    );
  });
});
