import { describe, expect, it } from "vitest";
import { hasResult, renderSkillResult, SKILL_RESULT_MAX_CHARS } from "./skill-result.js";

describe("hasResult", () => {
  it.each([
    [null],
    [undefined],
    [""],
    [" \n\t"],
    [[]],
    [{}],
    [{ message: null, items: [], note: "  " }],
    [[null, "", { a: [] }]],
  ])("takes %j as nothing to report", (output) => {
    expect(hasResult(output)).toBe(false);
  });

  it.each([["EUR 1.09"], [0], [false], [{ count: 0 }], [{ message: null, changed: false }], [[1]]])(
    "takes %j as something",
    (output) => {
      expect(hasResult(output)).toBe(true);
    },
  );
});

describe("renderSkillResult", () => {
  it.each([
    ["a string as it is", "# *EUR* 1.09", "# *EUR* 1.09"],
    [
      "an object a field a line",
      { title: "Rates", eur: 1.09, note: null, more: [1, 2] },
      "title: Rates\neur: 1.09\nmore: [1,2]",
    ],
    ["the value of a lone field", { message: "EUR 1.09", errors: [] }, "EUR 1.09"],
    ["a lone field's list an item a line", { lines: ["a", "", "b"] }, "a\nb"],
    ["a number", 7, "7"],
  ])("renders %s", (_label, output, text) => {
    expect(renderSkillResult(output, [])).toBe(text);
  });

  it("masks a declared secret wherever it stands: a string, a key, a number, a URL", () => {
    const secrets = ['p"w/1', "424242", ""];
    const output = {
      text: 'the key is p"w/1',
      nested: { list: ['p"w/1'], 'p"w/1': true },
      code: 424242,
      url: "https://x.example/?k=p%22w%2F1",
    };

    const text = renderSkillResult(output, secrets);

    expect(text).not.toContain('p"w/1');
    expect(text).not.toContain('p\\"w/1');
    expect(text).not.toContain("p%22w%2F1");
    expect(text).not.toContain("424242");
    expect(text).toContain("the key is <redacted>");
  });

  it("keeps every value when two field names are masked alike", () => {
    const text = renderSkillResult(
      { "key-one": "first", "key-two": "second", in: { "key-one": 1, "key-two": 2 } },
      ["key-one", "key-two"],
    );
    for (const value of ["first", "second", ":1", ":2"]) expect(text).toContain(value);
    expect(text).not.toContain("key-");
  });

  it("masks a secret stored with a line break after it", () => {
    expect(renderSkillResult("token hunter22!", ["hunter22!\n"])).toBe("token <redacted>");
  });

  it("masks what has a secret's shape though no manifest names it", () => {
    const token = `ghp_${"a".repeat(36)}`;
    expect(renderSkillResult(`used ${token}`, [])).not.toContain(token);
  });

  it("masks before it cuts, so no part of a secret is left at the end", () => {
    const secret = "S3CRETS3CRETS3CRET";
    const text = renderSkillResult(`${"x".repeat(SKILL_RESULT_MAX_CHARS - 6)}${secret}`, [secret]);
    expect(text).toHaveLength(SKILL_RESULT_MAX_CHARS);
    expect(text).not.toContain("S3C");
  });
});
