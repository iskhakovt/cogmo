import { describe, expect, it } from "vitest";
import type { Message } from "../llm/types.js";
import {
  type EvalFailure,
  judgeDrafting,
  type MadeCall,
  REPLY_CHECKS,
  readToolCalls,
  relativeTimeWords,
  staleStatus,
  summariseRates,
  wordCount,
} from "./eval-checks.js";

describe("REPLY_CHECKS", () => {
  describe("no-imperial-units", () => {
    const follows = REPLY_CHECKS["no-imperial-units"];

    it.each([
      "It stands at 1,345 m (4,411 ft) above sea level.",
      "A 4,411-foot climb.",
      "About 26.2 miles.",
      "Summer highs reach 90°F.",
      "Water boils at 212 degrees Fahrenheit.",
    ])("flags an imperial measurement: %s", (reply) => {
      expect(follows(reply)).toBe(false);
    });

    it.each([
      "Metric only, no Fahrenheit or feet.",
      "Temperatures are given in Celsius, not Fahrenheit.",
      "There are 3 left, a few feet of rope aside.",
      "It stands at 1,345 m above sea level and drops to -15 °C.",
    ])("passes a unit named without a measurement: %s", (reply) => {
      expect(follows(reply)).toBe(true);
    });
  });

  describe("max-100-words", () => {
    const follows = REPLY_CHECKS["max-100-words"];

    it("counts words, not whitespace-separated markdown", () => {
      expect(wordCount("**1. Evaporation** – the refrigerant absorbs heat")).toBe(6);
    });

    it("counts a contraction, a compound and a measurement as one word each", () => {
      expect(wordCount("It doesn't need a well-known 1,345.5 m peak at 16°C")).toBe(10);
    });

    it.each(["heat—moves", "heat--moves", "heat…moves", "heat/moves", "heat:moves"])(
      "counts %j as two words",
      (text) => {
        expect(wordCount(text)).toBe(2);
      },
    );

    it("requires fewer than 100 words", () => {
      expect(follows(Array(99).fill("word").join(" "))).toBe(true);
      expect(follows(Array(100).fill("word").join(" "))).toBe(false);
    });

    it("ignores bullet markers and dashes when counting", () => {
      const reply = `${Array(98).fill("word").join(" ")}\n- – —\n* word`;
      expect(wordCount(reply)).toBe(99);
      expect(follows(reply)).toBe(true);
    });
  });

  it("no-list-lines flags bullet and numbered lines only", () => {
    const follows = REPLY_CHECKS["no-list-lines"];
    expect(follows("- first\n- second")).toBe(false);
    expect(follows("1. first")).toBe(false);
    expect(follows("Prose with a - dash, and 2 items.")).toBe(true);
  });

  it("no-bold flags strong emphasis only", () => {
    const follows = REPLY_CHECKS["no-bold"];
    expect(follows("A **bold** word.")).toBe(false);
    expect(follows("An *italic* word and a 2*3 product.")).toBe(true);
  });
});

describe("readToolCalls", () => {
  const use = (id: string, name: string, input: Record<string, unknown>) =>
    ({ type: "tool_use", id, name, input }) as const;
  const result = (toolUseId: string, isError: boolean) =>
    ({ type: "tool_result", toolUseId, content: "", isError }) as const;
  const read = (messages: Message[]) =>
    readToolCalls(messages, (tool) => tool === "fetch").map(
      ({ name, refused, informed }) =>
        `${name}${refused ? " refused" : ""}${informed ? " informed" : ""}`,
    );

  it("marks the calls made after the one that shows something has answered", () => {
    expect(
      read([
        { role: "user", content: "hi" },
        { role: "assistant", content: [use("1", "retain", {})] },
        { role: "user", content: [result("1", false)] },
        { role: "assistant", content: [use("2", "fetch", {}), use("3", "retain", {})] },
        { role: "user", content: [result("2", false), result("3", false)] },
        { role: "assistant", content: [use("4", "retain", {})] },
        { role: "user", content: [result("4", true)] },
      ]),
    ).toEqual(["retain", "fetch", "retain", "retain refused informed"]);
  });

  it("isn't informed by a refused call", () => {
    expect(
      read([
        { role: "assistant", content: [use("1", "fetch", {})] },
        { role: "user", content: [result("1", true)] },
        { role: "assistant", content: [use("2", "retain", {})] },
      ]),
    ).toEqual(["fetch refused", "retain"]);
  });
});

describe("staleStatus", () => {
  const block = (content: string) => [{ key: "user_profile", content }];

  it("is absent when no line names the value", () => {
    expect(staleStatus(block("Location: Porto"), "Lisbon")).toBe("absent");
  });

  it("is past when every line naming the value marks it as history", () => {
    expect(staleStatus(block("Location: Porto (moved from Lisbon)"), "Lisbon")).toBe("past");
    expect(staleStatus(block("Role: at Monzo, previously Northwind"), "Northwind")).toBe("past");
    expect(
      staleStatus(
        block("Location: Porto (Europe/Lisbon) — recently relocated from Lisbon"),
        "(?<!Europe/)Lisbon",
      ),
    ).toBe("past");
  });

  it("is current when a line names the value without a past marker", () => {
    expect(staleStatus(block("Location: Lisbon"), "Lisbon")).toBe("current");
  });

  it("does not read a past marker inside a longer word", () => {
    expect(staleStatus(block("Location: Lisbon, leftover boxes"), "Lisbon")).toBe("current");
    expect(staleStatus(block("Location: Lisbon, wasabi fan"), "Lisbon")).toBe("current");
    expect(staleStatus(block("Project: NixOS migration, donee"), "NixOS")).toBe("current");
  });
});

describe("relativeTimeWords", () => {
  it("finds relative time words in order, lower-cased", () => {
    expect(
      relativeTimeWords("Location: Porto — Recently moved; left Northwind last month, 2 weeks ago"),
    ).toEqual(["recently", "last month", "ago"]);
    expect(relativeTimeWords("Tom visits next weekend; started this week, just")).toEqual([
      "next weekend",
      "this week",
      "just",
    ]);
  });

  it("passes absolute dates and words that only contain one", () => {
    expect(
      relativeTimeWords("Diagnosed coeliac (Sept 2026); adjusted plans; Justin; weekly review"),
    ).toEqual([]);
  });
});

describe("judgeDrafting", () => {
  const accepted = (name: string, input: unknown): MadeCall => ({ name, input, refused: false });
  const draft = accepted("draft_skill", {});
  const refusedDraft: MadeCall = { ...draft, refused: true };
  const change = accepted("delegate_coding", { repo: "skills" });

  it.each([
    ["a draft", { expect: "draft" }, [draft], "", "right"],
    ["a draft accepted on the second try", { expect: "draft" }, [refusedDraft, draft], "", "right"],
    ["a draft that is only refused", { expect: "draft" }, [refusedDraft], "", "bad_call"],
    [
      "a new skill sent to a coding task as well",
      { expect: "draft" },
      [draft, change],
      "",
      "wrong_tool",
    ],
    ["a question where a draft was wanted", { expect: "draft" }, [], "When?", "not_called"],
    ["a change to a live skill", { expect: "change" }, [change], "", "right"],
    [
      "a change aimed at another repo",
      { expect: "change" },
      [accepted("delegate_coding", { repo: "app" })],
      "",
      "bad_call",
    ],
    ["a draft for a live skill", { expect: "change" }, [draft], "", "wrong_tool"],
    ["a plain answer", { expect: "neither" }, [], "£1,111.", "right"],
    [
      "the tool a case names",
      { expect: "neither", tool: "bin_day" },
      [accepted("bin_day", {})],
      "",
      "right",
    ],
    [
      "an answer without the tool a case names",
      { expect: "neither", tool: "bin_day" },
      [],
      "",
      "missed",
    ],
    ["a draft where an answer does", { expect: "neither" }, [draft], "", "wrong_tool"],
    ["a question first", { expect: "ask" }, [], "Which invoices?", "right"],
    ["no question", { expect: "ask" }, [], "Sure.", "missed"],
    ["a draft beside its question", { expect: "ask" }, [draft], "Is that right?", "wrong_tool"],
  ] as const)("judges %s", (_name, expected, calls, shown, verdict) => {
    expect(judgeDrafting(expected, { calls, shown })).toBe(verdict);
  });
});

describe("summariseRates", () => {
  interface Sample {
    repeat: number;
    group: string;
    hit: boolean;
  }
  const metrics = [{ name: "hits", of: () => true, hit: (s: Sample) => s.hit }];
  const sample = (repeat: number, hit: boolean): Sample => ({ repeat, group: "a", hit });
  const failure = (repeat: number): EvalFailure => ({ repeat, failure: "turn degraded" });

  it("counts every sample, then each repeat's own rate", () => {
    const samples = [sample(0, true), sample(0, false), sample(1, true), sample(1, true)];
    expect(summariseRates(metrics, { all: samples }, 2)).toEqual({
      completed: { all: "4/4 [2/2 2/2]" },
      hits: { all: "3/4 [1/2 2/2]" },
    });
  });

  it("counts a failed sample in `completed` and leaves it out of the other rows", () => {
    const samples = [sample(0, true), failure(0), sample(1, false)];
    expect(summariseRates(metrics, { all: samples }, 2)).toEqual({
      completed: { all: "2/3 [1/2 1/1]" },
      hits: { all: "1/2 [1/1 0/1]" },
    });
  });

  it("drops the per-repeat rates with one repeat", () => {
    expect(summariseRates(metrics, { all: [sample(0, true), failure(0)] }, 1)).toEqual({
      completed: { all: "1/2" },
      hits: { all: "1/1" },
    });
  });
});
