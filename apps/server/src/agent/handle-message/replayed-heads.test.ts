import { describe, expect, it } from "vitest";
import type { Message } from "../../llm/types.js";
import { TranscriptHasher } from "../transcript-head.js";
import { firstDivergingIteration } from "./replayed-heads.js";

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
