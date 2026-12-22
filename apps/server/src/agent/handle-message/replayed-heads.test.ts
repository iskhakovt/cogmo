import { describe, expect, it } from "vitest";
import type { Message } from "../../llm/types.js";
import { TranscriptHasher } from "../transcript-head.js";
import { firstDivergingIteration, firstDivergingRequest } from "./replayed-heads.js";

const BASE = "b".repeat(64);
const messages: Message[] = [
  { role: "user", content: "one" },
  { role: "assistant", content: "two" },
  { role: "user", content: "three" },
];
const head = (length: number) => new TranscriptHasher().head(BASE, messages.slice(0, length));

describe("firstDivergingIteration", () => {
  it("returns null when every stored head is a prefix of the messages", () => {
    expect(firstDivergingIteration(BASE, messages, [head(1), head(3)])).toBeNull();
  });

  it("names the first iteration whose digest differs", () => {
    const tampered = { ...head(3), digest: "0".repeat(64) };
    expect(firstDivergingIteration(BASE, messages, [head(1), tampered])).toBe(2);
  });

  it("names an iteration whose head is shorter than the chain before it", () => {
    expect(firstDivergingIteration(BASE, messages, [head(3), head(1)])).toBe(2);
  });

  it("names an iteration whose head is longer than the messages", () => {
    expect(firstDivergingIteration(BASE, messages.slice(0, 2), [head(1), head(3)])).toBe(2);
  });

  it("names the first iteration when the base differs", () => {
    expect(firstDivergingIteration("c".repeat(64), messages, [head(1)])).toBe(1);
  });
});

describe("firstDivergingRequest", () => {
  const appended = messages.slice(1);
  const other = { ...head(2), digest: "0".repeat(64) };

  it("returns null when each request extends the one before it", () => {
    expect(firstDivergingRequest([], appended)).toBeNull();
    expect(firstDivergingRequest([head(1)], appended)).toBeNull();
    expect(firstDivergingRequest([head(1), head(2), head(3)], appended)).toBeNull();
  });

  it("names the first iteration whose request holds other messages than the one before it", () => {
    expect(firstDivergingRequest([head(1), other, head(3)], appended)).toBe(2);
  });

  it("names an iteration whose request is shorter than the one before it", () => {
    expect(firstDivergingRequest([head(2), head(1)], appended)).toBe(2);
  });

  it("names an iteration whose request is longer than the appended messages reach", () => {
    expect(firstDivergingRequest([head(1), head(3)], appended.slice(0, 1))).toBe(2);
  });

  it("compares no request without a digest", () => {
    expect(
      firstDivergingRequest([head(1), { length: 2, digest: null }, head(3)], appended),
    ).toBeNull();
  });
});
