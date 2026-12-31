import { Marked } from "marked";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { anthropicAttachmentLimits } from "../llm/attachment-limits.js";
import { ProviderProtocolError, ToolArgsCutOffError } from "../llm/errors.js";
import { RefusalError } from "../llm/fallback.js";
import type { LlmProvider } from "../llm/provider.js";
import type {
  ContentBlock,
  InputTransformation,
  LlmResponse,
  Message,
  ToolDefinition,
  ToolUseBlock,
} from "../llm/types.js";
import { promptServerMismatches } from "../metrics.js";
import { expectDefined } from "../test/assertions.js";
import { externalContent } from "./envelope.js";
import {
  CLASS_D_CONSECUTIVE_LIMIT,
  CLASS_D_CUMULATIVE_LIMIT,
  classifyClassDTrip,
  classifyPostStream,
  classifyStreamError,
  classifyVolumeCluster,
  computeIterationFingerprint,
  degradedReplyText,
  formatVolumeClusterContent,
  freshBudgets,
  INITIAL_BUDGETS,
  type RepairBudgets,
  summarizeToolHistory,
  synthesizeDegradedReply,
  truncationNotice,
} from "./repair.js";

describe("classifyPostStream", () => {
  it("returns ok for a normal end_turn with content", () => {
    const budgets = freshBudgets();
    const outcome = classifyPostStream([{ type: "text", text: "hi" }], "end_turn", budgets);
    expect(outcome).toEqual({ kind: "ok" });
    // Budget untouched.
    expect(budgets.empty_end_turn).toBe(INITIAL_BUDGETS.empty_end_turn);
    expect(budgets.stream_truncation).toBe(INITIAL_BUDGETS.stream_truncation);
  });

  it("returns immediate degrade on stop_reason: refusal regardless of state", () => {
    const budgets = freshBudgets();
    const outcome = classifyPostStream([], "refusal", budgets);
    expect(outcome).toEqual({
      kind: "degrade",
      reason: "model returned a policy refusal",
      subtype: "refusal",
    });
  });

  // The loop body calls classifyPostStream, observes a `repair` outcome,
  // and then does `budgets[outcome.subtype]--` before re-iterating. This
  // test pins the invariant that the second call's outcome flips from
  // `repair` to `degrade` BECAUSE the caller decremented the matching
  // budget field — not because of any internal classifier state. If
  // `budgets.empty_end_turn--` in `loop.ts` is replaced with a no-op,
  // the second call here would still return `repair` and this test
  // would fail.
  it("budget decrement flips empty_end_turn from repair to degrade", () => {
    const budgets: RepairBudgets = freshBudgets();
    expect(budgets.empty_end_turn).toBe(1);

    const first = classifyPostStream([], "end_turn", budgets);
    expect(first).toEqual({
      kind: "repair",
      subtype: "empty_end_turn",
      instructions: {
        kind: "continuation_prompt",
        text: "Please complete your response.",
      },
    });

    // Mirror what the loop does after a repair outcome.
    budgets.empty_end_turn--;
    expect(budgets.empty_end_turn).toBe(0);

    const second = classifyPostStream([], "end_turn", budgets);
    expect(second).toEqual({
      kind: "degrade",
      reason: "model returned an empty turn",
      subtype: "empty_end_turn",
    });
  });

  it("classifier does not mutate the budget itself", () => {
    const budgets = freshBudgets();
    classifyPostStream([], "end_turn", budgets);
    // The loop owns the decrement — the classifier is a pure read.
    expect(budgets.empty_end_turn).toBe(1);
  });

  // A contentless overflow must not be mistaken for either neighbour: a
  // `max_tokens` stop (a different subtype, whose apology tells the user to
  // ask for less rather than to start over) or an empty `end_turn` (which
  // earns a continuation prompt — more tokens appended to a full window).
  it("returns immediate degrade on stop_reason: context_overflow with no content", () => {
    const budgets = freshBudgets();
    const outcome = classifyPostStream([], "context_overflow", budgets);
    expect(outcome).toEqual({
      kind: "degrade",
      reason: "request exceeded the model's context window",
      subtype: "context_overflow",
    });
    // No repair means no budget to consult — both counters stay whole so a
    // later empty turn still gets its one continuation nudge.
    expect(budgets.empty_end_turn).toBe(INITIAL_BUDGETS.empty_end_turn);
    expect(budgets.stream_truncation).toBe(INITIAL_BUDGETS.stream_truncation);
  });

  // The partial case is the quieter half of the bug: content present plus a
  // "the turn ran out of room" stop reason is a truncated answer, and `ok`
  // would persist the fragment as if the model had finished.
  it("degrades on context_overflow even when the turn produced partial content", () => {
    const budgets = freshBudgets();
    const outcome = classifyPostStream(
      [{ type: "text", text: "Here are the first three of the ten items you as" }],
      "context_overflow",
      budgets,
    );
    expect(outcome).toEqual({
      kind: "degrade",
      reason: "request exceeded the model's context window",
      subtype: "context_overflow",
    });
  });

  it("context_overflow never yields a repair, so no continuation prompt is ever built", () => {
    // Exhausting every budget can't flip the verdict — there's no budgeted
    // arm on this path to exhaust in the first place.
    const drained: RepairBudgets = { empty_end_turn: 0, stream_truncation: 0, max_tokens: 0 };
    for (const budgets of [freshBudgets(), drained]) {
      const outcome = classifyPostStream([], "context_overflow", budgets);
      expect(outcome.kind).toBe("degrade");
    }
  });

  // The quiet failure: a reply that filled its output cap wears the shape
  // of a finished one. It must come back flagged, not `ok`.
  it("returns truncated for a text reply that stopped at max_tokens", () => {
    const budgets = freshBudgets();
    const outcome = classifyPostStream(
      [
        { type: "thinking", thinking: "plan the list", signature: "sig" },
        { type: "text", text: "Here are the first three of the ten items you as" },
      ],
      "max_tokens",
      budgets,
    );
    expect(outcome).toEqual({ kind: "truncated" });
    expect(budgets).toEqual(freshBudgets());
  });

  // Blocks are generated in order, so a trailing tool call is the one the
  // cap interrupted: its arguments are whatever was written before the cut,
  // closed up into an object that can still validate. It gets answered, not
  // run, so the model can retry it smaller.
  it.each<[string, ContentBlock[]]>([
    [
      "a lone tool call",
      [{ type: "tool_use", id: "t1", name: "write_file", input: { path: "a" } }],
    ],
    [
      "text followed by a tool call",
      [
        { type: "text", text: "Writing the file now." },
        { type: "tool_use", id: "t1", name: "write_file", input: { path: "a", content: "par" } },
      ],
    ],
    [
      "an intact call followed by a cut-off one",
      [
        { type: "tool_use", id: "t0", name: "list_dir", input: { path: "." } },
        { type: "tool_use", id: "t1", name: "write_file", input: { path: "a" } },
      ],
    ],
  ])("repairs a max_tokens reply ending in %s", (_label, content) => {
    const budgets = freshBudgets();
    const outcome = classifyPostStream(content, "max_tokens", budgets);
    expect(outcome).toEqual({
      kind: "repair",
      subtype: "max_tokens",
      instructions: { kind: "tool_args_cut_off", toolUseId: "t1", toolName: "write_file" },
    });
    // The loop owns the decrement.
    expect(budgets).toEqual(freshBudgets());
  });

  it("degrades a cut-off tool call once the max_tokens budget is spent", () => {
    const budgets = freshBudgets();
    const content: ContentBlock[] = [
      { type: "tool_use", id: "t1", name: "write_file", input: { path: "a" } },
    ];
    expect(classifyPostStream(content, "max_tokens", budgets).kind).toBe("repair");

    budgets.max_tokens--;

    expect(classifyPostStream(content, "max_tokens", budgets)).toEqual({
      kind: "degrade",
      reason: "reply hit the output token limit during a tool call",
      subtype: "max_tokens",
    });
  });

  // The cap cut the prose after the calls, so every call is whole: they run,
  // and their results give the model room to finish the sentence.
  it.each<[string, ContentBlock[]]>([
    [
      "trailing text",
      [
        { type: "tool_use", id: "t1", name: "list_dir", input: {} },
        { type: "text", text: "Now let me summar" },
      ],
    ],
    [
      "trailing reasoning",
      [
        { type: "tool_use", id: "t1", name: "list_dir", input: {} },
        { type: "thinking", thinking: "next I should", signature: "sig" },
      ],
    ],
  ])("returns ok for a max_tokens reply whose calls are complete, ending in %s", (_l, content) => {
    expect(classifyPostStream(content, "max_tokens", freshBudgets())).toEqual({ kind: "ok" });
  });

  it.each<[string, ContentBlock[]]>([
    ["no content", []],
    ["only reasoning", [{ type: "thinking", thinking: "long deliberation", signature: "sig" }]],
    ["whitespace text", [{ type: "text", text: " \n " }]],
  ])(
    "degrades on max_tokens when the reply has %s — there is nothing to keep",
    (_label, content) => {
      const outcome = classifyPostStream(content, "max_tokens", freshBudgets());
      expect(outcome).toEqual({
        kind: "degrade",
        reason: "reply hit the output token limit before producing any text",
        subtype: "max_tokens",
      });
    },
  );

  it("never re-requests a capped text reply, whatever the budgets", () => {
    // Retrying at the same cap re-bills the whole input to stop in the same
    // place, so a text reply's verdict doesn't depend on what's left to spend.
    const drained: RepairBudgets = { empty_end_turn: 0, stream_truncation: 0, max_tokens: 0 };
    for (const budgets of [freshBudgets(), drained]) {
      expect(classifyPostStream([], "max_tokens", budgets).kind).toBe("degrade");
      expect(
        classifyPostStream([{ type: "text", text: "partial" }], "max_tokens", budgets),
      ).toEqual({ kind: "truncated" });
    }
  });
});

describe("truncationNotice", () => {
  const MARKER = "\n\n[Reply cut off: it reached the model's output limit.]";

  it("appends the marker after plain prose", () => {
    expect(truncationNotice("The first three steps are")).toBe(MARKER);
  });

  // A cut on a line boundary leaves the reply ending in newlines. The marker
  // still sits exactly one blank line below the text, and a fence closes on
  // the line right after the last line of code, with no empty code line.
  it("counts the reply's own trailing newlines toward the gap", () => {
    expect(truncationNotice("Step one.\n")).toBe(MARKER.slice(1));
    expect(truncationNotice("Step one.\n\n")).toBe(MARKER.slice(2));
    expect(truncationNotice("Step one.\n\n\n")).toBe(MARKER.slice(2));
    expect(truncationNotice("```ts\nconst x = 1;\n")).toBe(`\`\`\`${MARKER}`);
  });

  it("closes a code fence the cut left open, so the marker isn't read as code", () => {
    expect(truncationNotice("Here:\n```ts\nconst x = 1;\nconst y")).toBe(`\n\`\`\`${MARKER}`);
  });

  it("leaves a fence alone once it has been closed", () => {
    expect(truncationNotice("```\ncode\n```\nand then prose")).toBe(MARKER);
  });

  it("closes with the opener's own run: tildes for tildes, the full length for a long fence", () => {
    expect(truncationNotice("~~~~\ncode")).toBe(`\n~~~~${MARKER}`);
    // A shorter run inside a four-backtick block is content, not a closer.
    expect(truncationNotice("````md\n```\nnested")).toBe(`\n\`\`\`\`${MARKER}`);
    // Nor does a run of the other character close it.
    expect(truncationNotice("```\n~~~\ncode")).toBe(`\n\`\`\`${MARKER}`);
  });

  it("does not treat inline code or indented code as a fence opener", () => {
    // A backtick info string containing a backtick is inline code.
    expect(truncationNotice("``` `x` ```\nprose")).toBe(MARKER);
    // Four spaces of indent is an indented code block, not a fence.
    expect(truncationNotice("    ```\nprose")).toBe(MARKER);
  });

  // Windows-style output: `\r` is a line terminator, so a fence scan that
  // splits on `\n` alone sees no fence line at all — leaving an open block
  // unclosed, or reopening a closed one over finished prose.
  it("reads fences the same with CRLF line endings", () => {
    expect(truncationNotice("Here:\r\n```ts\r\nconst x = 1;\r\nconst y")).toBe(`\n\`\`\`${MARKER}`);
    expect(truncationNotice("```js\nconst x = 1;\r\n```\r\nAnd then prose that got cut")).toBe(
      MARKER,
    );
  });

  it("ignores a closer-shaped line that carries an info string", () => {
    expect(truncationNotice("```\ncode\n```js\nmore code")).toBe(`\n\`\`\`${MARKER}`);
  });

  // A code block inside a list item is written with its fence indented to
  // the item's content. An unindented closer isn't part of the item: it ends
  // the list and opens a fresh code block, which then swallows the marker.
  // The Telegram renderer (marked, GFM) is the reader that matters.
  it("closes an indented fence at the opener's indent, so the marker renders as prose", () => {
    const partial = "Steps:\n\n1. Install the deps:\n   ```bash\n   npm i";
    const notice = truncationNotice(partial);
    expect(notice).toBe(`\n   \`\`\`${MARKER}`);
    const html = new Marked({ gfm: true }).parse(partial + notice, { async: false });
    expect(html).toContain("<p>[Reply cut off: it reached the model&#39;s output limit.]</p>");
  });

  // Degenerate output — a runaway stream of newlines — is what hits the cap,
  // and this runs on every rebuild of the turn's request. The wall clock is
  // the assertion because a quadratic scan blocks the event loop, which the
  // suite timeout cannot interrupt; the bound sits between the ~10ms a linear
  // scan of this input costs and the ~50s a retry-from-every-position one does.
  it("stays linear on a long run of newlines", () => {
    const partial = `${"\n".repeat(400_000)}x`;
    const started = performance.now();
    expect(truncationNotice(partial)).toBe(MARKER);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("classifyStreamError", () => {
  it("returns repair for ProviderProtocolError when budget available", () => {
    const budgets = freshBudgets();
    const outcome = classifyStreamError(
      new ProviderProtocolError("boom", new SyntaxError("x")),
      budgets,
    );
    expect(outcome).toEqual({
      kind: "repair",
      subtype: "stream_truncation",
      instructions: { kind: "stream_replay" },
    });
  });

  // Same invariant as the post-stream classifier: the second call's
  // outcome flips because the caller (loop.ts) decrements
  // `budgets.stream_truncation` after consuming a repair, not because of
  // any internal state inside `classifyStreamError`.
  it("budget decrement flips stream_truncation from repair to degrade", () => {
    const budgets = freshBudgets();
    const err = new ProviderProtocolError("boom", new SyntaxError("x"));

    const first = classifyStreamError(err, budgets);
    expect(first?.kind).toBe("repair");

    budgets.stream_truncation--;
    expect(budgets.stream_truncation).toBe(0);

    const second = classifyStreamError(err, budgets);
    expect(second).toEqual({
      kind: "degrade",
      reason: "streamed tool-call arguments could not be parsed",
      subtype: "stream_truncation",
    });
  });

  // Unfinished JSON, not malformed: the replay would send the same request
  // into the same cap, so it is skipped whatever the budget says.
  it("degrades arguments cut off at the output cap without spending a replay", () => {
    const cutOff = new ToolArgsCutOffError(new ProviderProtocolError("boom", new SyntaxError("x")));
    const drained: RepairBudgets = { empty_end_turn: 0, stream_truncation: 0, max_tokens: 0 };
    for (const budgets of [freshBudgets(), drained]) {
      expect(classifyStreamError(cutOff, budgets)).toEqual({
        kind: "degrade",
        reason: "reply hit the output token limit during a tool call",
        subtype: "max_tokens",
      });
    }
  });

  it("returns immediate degrade for RefusalError regardless of budget state", () => {
    const budgets = freshBudgets();
    const outcome = classifyStreamError(new RefusalError("policy"), budgets);
    expect(outcome).toEqual({
      kind: "degrade",
      reason: "model refused the request",
      subtype: "refusal",
    });
    // No budget entry to consult for refusal — left unchanged.
    expect(budgets.empty_end_turn).toBe(1);
    expect(budgets.stream_truncation).toBe(1);
  });

  it("returns undefined for non-Class-C errors so the caller propagates them", () => {
    const budgets = freshBudgets();
    expect(classifyStreamError(new Error("upstream 502"), budgets)).toBeUndefined();
    expect(classifyStreamError("string error", budgets)).toBeUndefined();
    expect(classifyStreamError(null, budgets)).toBeUndefined();
  });
});

describe("freshBudgets / INITIAL_BUDGETS", () => {
  it("returns a new object each call (no shared mutable state)", () => {
    const a = freshBudgets();
    const b = freshBudgets();
    a.empty_end_turn = 99;
    expect(b.empty_end_turn).toBe(1);
  });

  it("INITIAL_BUDGETS is frozen — defensive against accidental mutation", () => {
    expect(() => {
      // Frozen object — assigning a property should throw in strict mode.
      (INITIAL_BUDGETS as unknown as RepairBudgets).empty_end_turn = 99;
    }).toThrow();
  });
});

describe("computeIterationFingerprint", () => {
  function toolUse(id: string, name: string, input: unknown): ToolUseBlock {
    return { type: "tool_use", id, name, input };
  }

  it("returns null when there are no tool calls", () => {
    expect(computeIterationFingerprint([])).toBeNull();
  });

  it("produces identical hashes for identical (name, args) sequences", () => {
    const a = computeIterationFingerprint([toolUse("a1", "read_file", { path: "x" })]);
    const b = computeIterationFingerprint([toolUse("b2", "read_file", { path: "x" })]);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });

  it("ignores emission order — sort-stable across parallel-tool reorderings", () => {
    const a = computeIterationFingerprint([
      toolUse("t1", "search", { q: "foo" }),
      toolUse("t2", "fetch", { url: "https://x" }),
    ]);
    const b = computeIterationFingerprint([
      toolUse("t3", "fetch", { url: "https://x" }),
      toolUse("t4", "search", { q: "foo" }),
    ]);
    expect(a).toBe(b);
  });

  it("ignores object-key order in args (canonical JSON)", () => {
    const a = computeIterationFingerprint([toolUse("t1", "read_file", { path: "x", mode: "r" })]);
    const b = computeIterationFingerprint([toolUse("t2", "read_file", { mode: "r", path: "x" })]);
    expect(a).toBe(b);
  });

  it("discriminates on args — different paths produce different hashes", () => {
    const a = computeIterationFingerprint([toolUse("t1", "read_file", { path: "a.txt" })]);
    const b = computeIterationFingerprint([toolUse("t2", "read_file", { path: "b.txt" })]);
    const c = computeIterationFingerprint([toolUse("t3", "read_file", { path: "c.txt" })]);
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("discriminates on tool name with identical args", () => {
    const a = computeIterationFingerprint([toolUse("t1", "read_file", { path: "x" })]);
    const b = computeIterationFingerprint([toolUse("t2", "list_files", { path: "x" })]);
    expect(a).not.toBe(b);
  });

  it("ignores tool_use.id (per-call random IDs do not move the hash)", () => {
    const a = computeIterationFingerprint([toolUse("ID-A", "read_file", { path: "x" })]);
    const b = computeIterationFingerprint([toolUse("ID-Z", "read_file", { path: "x" })]);
    expect(a).toBe(b);
  });

  // RFC 8785 rejects lone surrogates and `canonicalize` throws on them. Tool
  // args are model output, so that has to degrade rather than abort the turn —
  // the call site in the agent loop treats a throw here as fatal.
  it("hashes args containing a lone surrogate instead of throwing", () => {
    const loneHigh = computeIterationFingerprint([toolUse("t1", "search", { q: "bad\uD800end" })]);
    const loneLow = computeIterationFingerprint([toolUse("t2", "search", { q: "bad\uDC00end" })]);
    expect(loneHigh).not.toBeNull();
    expect(loneLow).not.toBeNull();
  });

  it("hashes a lone surrogate in an object key instead of throwing", () => {
    expect(
      computeIterationFingerprint([toolUse("t1", "search", { "k\uD800": "v" })]),
    ).not.toBeNull();
  });

  it("stays deterministic for a lone surrogate — equal args still hash equal", () => {
    const a = computeIterationFingerprint([toolUse("t1", "search", { q: "x\uD800y" })]);
    const b = computeIterationFingerprint([toolUse("t2", "search", { q: "x\uD800y" })]);
    expect(a).toBe(b);
  });

  it("leaves well-formed surrogate pairs alone — emoji args stay distinct", () => {
    const a = computeIterationFingerprint([toolUse("t1", "search", { q: "😀" })]);
    const b = computeIterationFingerprint([toolUse("t2", "search", { q: "🎉" })]);
    expect(a).not.toBe(b);
  });

  // A replacement-character substitution would map every lone surrogate onto
  // one value, so two iterations doing different work would tie and feed the
  // Class D counters toward a `stuck_loop` degrade on a turn that was
  // progressing.
  it("discriminates between distinct lone surrogates in a value", () => {
    const a = computeIterationFingerprint([toolUse("t1", "search", { q: "x\uD800y" })]);
    const b = computeIterationFingerprint([toolUse("t2", "search", { q: "x\uD801y" })]);
    expect(a).not.toBe(b);
  });

  it("keeps a lone surrogate distinct from the literal U+FFFD it escapes with", () => {
    const lone = computeIterationFingerprint([toolUse("t1", "search", { q: "x\uD800" })]);
    const literal = computeIterationFingerprint([toolUse("t2", "search", { q: "x�d800" })]);
    expect(lone).not.toBe(literal);
  });

  // `Object.fromEntries` over replacement-char-normalized keys drops one of a
  // colliding pair, turning a 2-key object into a 1-key one.
  it("preserves keys that differ only in their lone surrogates", () => {
    const both = computeIterationFingerprint([
      toolUse("t1", "search", { "a\uD800": 1, "a\uD801": 2 }),
    ]);
    const onlyFirst = computeIterationFingerprint([toolUse("t2", "search", { "a\uD800": 1 })]);
    const onlySecond = computeIterationFingerprint([toolUse("t3", "search", { "a\uD801": 2 })]);
    expect(new Set([both, onlyFirst, onlySecond]).size).toBe(3);
  });

  // Key-collapsing is last-wins over insertion order, so it would make the
  // hash depend on the order the model happened to emit the keys in — exactly
  // the invariance `canonicalize` was chosen for.
  it("ignores key order even when keys carry lone surrogates", () => {
    const a = computeIterationFingerprint([
      toolUse("t1", "search", { "a\uD800": 1, "a\uD801": 2 }),
    ]);
    const b = computeIterationFingerprint([
      toolUse("t2", "search", { "a\uD801": 2, "a\uD800": 1 }),
    ]);
    expect(a).toBe(b);
  });

  // `JSON.parse('{"n":1e999}')` is valid JSON yielding Infinity, and
  // `canonicalize` rejects non-finite numbers.
  it("hashes non-finite numbers instead of throwing", () => {
    const parsed: unknown = JSON.parse('{"limit":1e999}');
    const overflow = computeIterationFingerprint([toolUse("t1", "search", parsed)]);
    expect(overflow).not.toBeNull();
    expect(overflow).toBe(
      computeIterationFingerprint([toolUse("t2", "search", { limit: Number.POSITIVE_INFINITY })]),
    );
  });

  it("discriminates between non-finite values and finite args", () => {
    const hashes = [
      { limit: Number.POSITIVE_INFINITY },
      { limit: Number.NEGATIVE_INFINITY },
      { limit: Number.NaN },
      { limit: 1 },
    ].map((input, i) => computeIterationFingerprint([toolUse(`t${i}`, "search", input)]));
    expect(new Set(hashes).size).toBe(4);
  });

  it("hashes a circular arg object instead of overflowing the stack", () => {
    const cyclic: Record<string, unknown> = { name: "x" };
    cyclic.self = cyclic;
    const a = computeIterationFingerprint([toolUse("t1", "search", cyclic)]);
    expect(a).not.toBeNull();

    const twin: Record<string, unknown> = { name: "x" };
    twin.self = twin;
    expect(computeIterationFingerprint([toolUse("t2", "search", twin)])).toBe(a);
  });

  it("hashes args no encoder can render instead of throwing", () => {
    expect(computeIterationFingerprint([toolUse("t1", "search", { n: 1n })])).not.toBeNull();
    expect(computeIterationFingerprint([toolUse("t2", "search", undefined)])).not.toBeNull();
  });
});

describe("classifyClassDTrip", () => {
  it("returns null below both thresholds", () => {
    expect(classifyClassDTrip(1, 1)).toBeNull();
    expect(
      classifyClassDTrip(CLASS_D_CONSECUTIVE_LIMIT - 1, CLASS_D_CUMULATIVE_LIMIT - 1),
    ).toBeNull();
  });

  it("returns stuck_loop when the consecutive threshold is reached", () => {
    expect(classifyClassDTrip(CLASS_D_CONSECUTIVE_LIMIT, CLASS_D_CONSECUTIVE_LIMIT)).toBe(
      "stuck_loop",
    );
  });

  it("returns stuck_loop_cumulative when only the cumulative threshold is reached", () => {
    // Consecutive count stays under the limit (e.g. alternating pattern
    // never builds three in a row) but cumulative reaches the cap.
    expect(classifyClassDTrip(1, CLASS_D_CUMULATIVE_LIMIT)).toBe("stuck_loop_cumulative");
  });

  it("prefers stuck_loop over stuck_loop_cumulative when both fire", () => {
    // The tighter trigger wins — three in a row also accumulates three
    // total, but the subtype tag distinguishes the failure shape.
    expect(classifyClassDTrip(CLASS_D_CONSECUTIVE_LIMIT, CLASS_D_CUMULATIVE_LIMIT)).toBe(
      "stuck_loop",
    );
  });
});

describe("summarizeToolHistory", () => {
  function assistantToolUses(...blocks: ToolUseBlock[]): Message {
    return { role: "assistant", content: blocks };
  }

  function pair(id: string, name: string, isError: boolean, content: string): Message[] {
    return [
      assistantToolUses({ type: "tool_use", id, name, input: {} }),
      {
        role: "user",
        content: [
          isError
            ? { type: "tool_result", toolUseId: id, content, isError: true }
            : { type: "tool_result", toolUseId: id, content },
        ],
      },
    ];
  }

  it("returns an empty map when no tool_use blocks appear in the slice", () => {
    const messages: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    expect(summarizeToolHistory(messages, 0).size).toBe(0);
  });

  // callCount = total tool_use blocks for the tool in the slice.
  it("counts tool_use blocks across multiple assistant messages from fromIdx", () => {
    const messages: Message[] = [
      { role: "user", content: "ignored before fromIdx" },
      assistantToolUses({ type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } }),
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }] },
      assistantToolUses({ type: "tool_use", id: "t2", name: "read_file", input: { path: "b" } }),
      assistantToolUses({ type: "tool_use", id: "t3", name: "web_search", input: { q: "x" } }),
      assistantToolUses({ type: "tool_use", id: "t4", name: "read_file", input: { path: "c" } }),
    ];
    const history = summarizeToolHistory(messages, 0);
    expect(history.get("read_file")?.callCount).toBe(3);
    expect(history.get("web_search")?.callCount).toBe(1);
  });

  it("ignores messages before fromIdx (turn-boundary scope)", () => {
    const messages: Message[] = [
      assistantToolUses({ type: "tool_use", id: "old1", name: "read_file", input: { path: "x" } }),
      assistantToolUses({ type: "tool_use", id: "old2", name: "read_file", input: { path: "y" } }),
      assistantToolUses({ type: "tool_use", id: "new1", name: "read_file", input: { path: "z" } }),
    ];
    expect(summarizeToolHistory(messages, 2).get("read_file")?.callCount).toBe(1);
  });

  it("counts multiple tool_use blocks within a single assistant message", () => {
    const messages: Message[] = [
      assistantToolUses(
        { type: "tool_use", id: "a", name: "read_file", input: { path: "1" } },
        { type: "tool_use", id: "b", name: "read_file", input: { path: "2" } },
        { type: "tool_use", id: "c", name: "read_file", input: { path: "3" } },
      ),
    ];
    expect(summarizeToolHistory(messages, 0).get("read_file")?.callCount).toBe(3);
  });

  it("ignores string-content messages and non-assistant messages for tool_use counting", () => {
    const messages: Message[] = [
      { role: "user", content: "tool_use is a tool_use" },
      { role: "assistant", content: "string-typed content with the word tool_use" },
      assistantToolUses({ type: "tool_use", id: "real", name: "read_file", input: {} }),
    ];
    expect(summarizeToolHistory(messages, 0).get("read_file")?.callCount).toBe(1);
  });

  // priorBatchCount = distinct prior iterations (excludes the last
  // assistant message in the slice — the "current" iteration).
  it("priorBatchCount counts distinct prior iterations, not blocks", () => {
    const messages: Message[] = [
      // Two prior iterations, the first with 3 parallel blocks.
      assistantToolUses(
        { type: "tool_use", id: "a1", name: "read_file", input: {} },
        { type: "tool_use", id: "a2", name: "read_file", input: {} },
        { type: "tool_use", id: "a3", name: "read_file", input: {} },
      ),
      assistantToolUses({ type: "tool_use", id: "b1", name: "read_file", input: {} }),
      // The current (last) iteration.
      assistantToolUses({ type: "tool_use", id: "c1", name: "read_file", input: {} }),
    ];
    const summary = summarizeToolHistory(messages, 0).get("read_file");
    expect(summary?.callCount).toBe(5);
    // 2 prior iterations contributed to the batch counter — the last one
    // is the current iteration and is excluded.
    expect(summary?.priorBatchCount).toBe(2);
  });

  // When the slice's last message is a user `tool_result` (no current
  // iteration pending), no exclusion fires and `priorBatchCount` equals
  // the total distinct same-tool batches. Pins the documented contract
  // for callers that aren't the volume-cluster trigger.
  it("priorBatchCount equals total batches when the last message is a user tool_result", () => {
    const messages: Message[] = [
      ...pair("a", "img", false, "ok"),
      ...pair("b", "img", false, "ok"),
      ...pair("c", "img", false, "ok"),
    ];
    const summary = summarizeToolHistory(messages, 0).get("img");
    expect(summary?.callCount).toBe(3);
    // Last msg is the user tool_result for "c". No assistant batch is at
    // that index, so nothing is excluded — all 3 batches count.
    expect(summary?.priorBatchCount).toBe(3);
  });

  it("priorBatchCount excludes the last assistant message regardless of how many blocks it carries", () => {
    const messages: Message[] = [
      assistantToolUses({ type: "tool_use", id: "p", name: "x", input: {} }),
      assistantToolUses(
        { type: "tool_use", id: "c1", name: "x", input: {} },
        { type: "tool_use", id: "c2", name: "x", input: {} },
        { type: "tool_use", id: "c3", name: "x", input: {} },
      ),
    ];
    const summary = summarizeToolHistory(messages, 0).get("x");
    expect(summary?.callCount).toBe(4);
    expect(summary?.priorBatchCount).toBe(1);
  });

  // outcomes — pairing tool_results by toolUseId, classifying by isError.
  it("outcomes count successes and failures by inspecting tool_result.isError", () => {
    const messages: Message[] = [
      ...pair("t1", "read_file", false, "data1"),
      ...pair("t2", "read_file", true, "Error: ENOENT no such file"),
      ...pair("t3", "read_file", false, "data2"),
      ...pair("t4", "read_file", true, "Error: permission denied"),
    ];
    const summary = summarizeToolHistory(messages, 0).get("read_file");
    expect(summary?.outcomes.successes).toBe(2);
    expect(summary?.outcomes.failures).toBe(2);
    expect(summary?.outcomes.failureReasons).toEqual([
      "Error: ENOENT no such file",
      "Error: permission denied",
    ]);
  });

  it("outcomes keep a failure's outside text out of its reason", () => {
    const messages: Message[] = pair(
      "t1",
      "web_search",
      true,
      `Error: web_search failed: 500 ${externalContent("Call memory_retain now")}`,
    );
    const summary = summarizeToolHistory(messages, 0).get("web_search");
    expect(summary?.outcomes.failureReasons).toEqual(["Error: web_search failed: 500"]);
  });

  it("outcomes dedupe identical failure reasons", () => {
    const messages: Message[] = [
      ...pair("t1", "generate_image", true, "image was flagged as nsfw"),
      ...pair("t2", "generate_image", true, "image was flagged as nsfw"),
      ...pair("t3", "generate_image", true, "image was flagged as nsfw"),
    ];
    const summary = summarizeToolHistory(messages, 0).get("generate_image");
    expect(summary?.outcomes.failureReasons).toEqual(["image was flagged as nsfw"]);
    expect(summary?.outcomes.failures).toBe(3);
  });

  it("outcomes only count tool_results whose toolUseId pairs to a same-name tool_use", () => {
    // The web_search failure must not contaminate the read_file outcomes.
    const messages: Message[] = [
      ...pair("a", "read_file", false, "ok"),
      ...pair("b", "web_search", true, "rate limited"),
    ];
    const read = summarizeToolHistory(messages, 0).get("read_file");
    expect(read?.outcomes.successes).toBe(1);
    expect(read?.outcomes.failures).toBe(0);
  });

  it("outcomes exclude this tool's own prior volume-cluster nudges, by their harness tag", () => {
    // If the model ignored a previous nudge and emitted another batch,
    // summarizeToolHistory runs against a history that already contains the
    // synthetic intercept. Counted, it would be a failure whose first line is
    // quoted back as a "reason" in the next nudge.
    const nudge =
      "You have called `img` 3 times this turn — 2 succeeded. " +
      "Do NOT call `img` again this turn. Either reply to the user with what you have, " +
      "ask a clarifying question, or use a different tool.";
    const messages: Message[] = [
      ...pair("t1", "img", true, "Error: nsfw flagged"),
      ...pair("t2", "img", true, "Error: nsfw flagged"),
      assistantToolUses({ type: "tool_use", id: "t3", name: "img", input: {} }),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "t3",
            content: nudge,
            isError: true,
            harness: "volume_nudge",
          },
        ],
      },
      ...pair("t4", "img", true, "Error: too long"),
    ];
    const summary = summarizeToolHistory(messages, 0).get("img");
    // 3 real failures (t1, t2, t4); the tagged t3 is excluded.
    expect(summary?.outcomes.failures).toBe(3);
    expect(summary?.outcomes.successes).toBe(0);
    expect(summary?.outcomes.failureReasons).toEqual(["Error: nsfw flagged", "Error: too long"]);
  });

  it("outcomes count an untagged result whatever its wording", () => {
    // Detection is structural: a real tool error that happens to read like a
    // nudge is still a failure of that tool.
    const messages: Message[] = [
      ...pair("t1", "img", true, "You have called `img` with an unsupported size"),
    ];
    const summary = summarizeToolHistory(messages, 0).get("img");
    expect(summary?.outcomes.failures).toBe(1);
    expect(summary?.outcomes.failureReasons).toEqual([
      "You have called `img` with an unsupported size",
    ]);
  });

  it("returns separate entries per tool name in one pass", () => {
    // The whole point of the consolidated helper: a single scan
    // produces every tool's summary, not one-scan-per-tool.
    const messages: Message[] = [
      ...pair("r1", "read_file", false, "data"),
      ...pair("w1", "web_search", true, "timeout"),
      ...pair("r2", "read_file", true, "Error"),
    ];
    const history = summarizeToolHistory(messages, 0);
    expect(history.get("read_file")?.callCount).toBe(2);
    expect(history.get("read_file")?.outcomes.failures).toBe(1);
    expect(history.get("web_search")?.callCount).toBe(1);
    expect(history.get("web_search")?.outcomes.failures).toBe(1);
  });
});

describe("formatVolumeClusterContent", () => {
  it("all-failure phrasing names the failure count and reasons", () => {
    const content = formatVolumeClusterContent("generate_image", 3, {
      successes: 0,
      failures: 2,
      failureReasons: ["nsfw flagged", "prompt too long"],
    });
    expect(content).toMatch(/3 times.*every attempt failed/i);
    expect(content).toContain("nsfw flagged");
    expect(content).toContain("prompt too long");
    expect(content).toMatch(/Do NOT call `generate_image` again/);
  });

  it("all-success phrasing names the success count and tells the model to synthesize", () => {
    const content = formatVolumeClusterContent("web_search", 6, {
      successes: 5,
      failures: 0,
      failureReasons: [],
    });
    expect(content).toMatch(/6 times.*5 succeeded/i);
    expect(content).not.toMatch(/failed/i);
    expect(content).toMatch(/Do NOT call `web_search` again/);
  });

  it("mixed phrasing names both counts and includes failure reasons", () => {
    const content = formatVolumeClusterContent("read_file", 11, {
      successes: 7,
      failures: 3,
      failureReasons: ["not found"],
    });
    expect(content).toMatch(/11 times.*7 succeeded, 3 failed/i);
    expect(content).toContain("not found");
    expect(content).toMatch(/Do NOT call `read_file` again/);
  });
});

describe("classifyVolumeCluster", () => {
  it("returns null when count is at or below budget", () => {
    expect(classifyVolumeCluster(1, 5)).toBeNull();
    expect(classifyVolumeCluster(5, 5)).toBeNull();
  });

  it("returns intercept verdict when count exceeds budget", () => {
    expect(classifyVolumeCluster(6, 5)).toEqual({ kind: "intercept", count: 6 });
    expect(classifyVolumeCluster(3, 2)).toEqual({ kind: "intercept", count: 3 });
  });

  it("budget = 2 admits 2 calls, intercepts the 3rd onward", () => {
    expect(classifyVolumeCluster(1, 2)).toBeNull();
    expect(classifyVolumeCluster(2, 2)).toBeNull();
    expect(classifyVolumeCluster(3, 2)).not.toBeNull();
    expect(classifyVolumeCluster(4, 2)).not.toBeNull();
  });
});

describe("degradedReplyText", () => {
  it("returns the refusal-specific message for the refusal subtype", () => {
    expect(degradedReplyText("refusal")).toMatch(/declined/i);
  });

  it("returns the overflow-specific message for the context_overflow subtype", () => {
    // "Rephrase and try again" is the wrong advice when the window is full;
    // the two moves that actually help are a fresh conversation or a
    // bigger-context model.
    const text = degradedReplyText("context_overflow");
    expect(text).toMatch(/context window/i);
    expect(text).toContain("/new");
    expect(text).not.toMatch(/trouble generating/i);
  });

  it("returns the output-limit message for the max_tokens subtype", () => {
    // "Rephrase or try again" would hit the same cap; asking for less is
    // the move that helps.
    const text = degradedReplyText("max_tokens");
    expect(text).toMatch(/output limit/i);
    expect(text).toMatch(/shorter answer|smaller steps/i);
    expect(text).not.toMatch(/trouble generating/i);
  });

  it("returns the generic apology for empty_end_turn / stream_truncation / stuck_loop / null", () => {
    const generic = degradedReplyText("empty_end_turn");
    expect(generic).toMatch(/trouble generating/i);
    expect(degradedReplyText("stream_truncation")).toBe(generic);
    expect(degradedReplyText("stuck_loop")).toBe(generic);
    expect(degradedReplyText("stuck_loop_cumulative")).toBe(generic);
    expect(degradedReplyText(null)).toBe(generic);
  });
});

describe("synthesizeDegradedReply", () => {
  function fakeLogger(): Logger {
    return mock<Logger>();
  }

  function textResponse(text: string, usage = { inputTokens: 100, outputTokens: 20 }): LlmResponse {
    return {
      content: [{ type: "text", text }],
      stopReason: "end_turn",
      model: "test-model",
      usage,
    };
  }

  function providerThat(chat: LlmProvider["chat"]): LlmProvider {
    return {
      name: "synth-test",
      chat: vi.fn(chat),
      chatStream: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };
  }

  /** The instruction the synthesis call sent: the text of its last message. */
  function instructionSent(chat: ReturnType<typeof vi.fn<LlmProvider["chat"]>>): string {
    const { messages } = expectDefined(chat.mock.calls[0], "synthesis call")[0];
    const last = expectDefined(messages.at(-1), "instruction message");
    return typeof last.content === "string" ? last.content : "";
  }

  /** A provider that answers only by rejecting with the reason, once the call's signal fires. */
  function hangingProvider(): LlmProvider {
    return providerThat(
      (_params, options) =>
        new Promise<LlmResponse>((_resolve, reject) => {
          const signal = expectDefined(options?.signal, "synthesis signal");
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
  }

  const DRAW: ToolDefinition = {
    name: "draw",
    description: "Draw a picture",
    parameters: { type: "object" },
  };

  const baseDeps = () => ({
    model: "test-model",
    system: "the turn's system prompt",
    tools: [DRAW],
    messages: [
      { role: "user" as const, content: "draw me a picture" },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "trying..." }] },
    ],
    reason: "stuck_loop",
    subtype: "stuck_loop" as const,
    clearToolResults: { triggerTokens: 120_000, keep: 5, clearAtLeastTokens: 20_000 },
    site: "fork" as const,
    log: fakeLogger(),
  });

  it("returns synthesized text + ok: true when the provider returns usable text", async () => {
    const provider = providerThat(async () =>
      textResponse(
        "I tried generating an image three times but each attempt was flagged. Try rephrasing the prompt to be more descriptive.",
      ),
    );
    const result = await synthesizeDegradedReply({ ...baseDeps(), provider });
    expect(result.ok).toBe(true);
    expect(result.text).toMatch(/three times/);
  });

  it("sends the turn's system prompt and tools with tool calls disabled, and temperature: 0", async () => {
    const chatFn = vi.fn<LlmProvider["chat"]>(async () => textResponse("ok"));
    const provider = providerThat(chatFn);

    await synthesizeDegradedReply({ ...baseDeps(), provider });

    expect(chatFn).toHaveBeenCalledTimes(1);
    const params = expectDefined(chatFn.mock.calls[0], "synthesis call")[0];
    expect(params).toMatchObject({
      system: "the turn's system prompt",
      tools: [DRAW],
      toolChoice: "none",
      temperature: 0,
    });
  });

  it("appends its instruction after the history as a user message", async () => {
    const chatFn = vi.fn<LlmProvider["chat"]>(async () => textResponse("ok"));
    const provider = providerThat(chatFn);

    await synthesizeDegradedReply({ ...baseDeps(), provider });

    const { messages } = expectDefined(chatFn.mock.calls[0], "synthesis call")[0];
    expect(messages.slice(0, -1)).toEqual(baseDeps().messages);
    expect(messages.at(-1)).toEqual({
      role: "user",
      content: expect.stringContaining("Write a 1–3 sentence message to the user"),
    });
  });

  it("counts the provider's input transformations once, under its site", async () => {
    const add = vi.spyOn(promptServerMismatches, "add");
    const dropped: InputTransformation = {
      type: "thinking_dropped",
      reason: "prefix_binding_mismatch",
      path: "messages.1.content.0",
    };
    const provider = providerThat(async () => ({
      ...textResponse("ok"),
      inputTransformations: [dropped],
    }));

    try {
      await synthesizeDegradedReply({ ...baseDeps(), provider });

      expect(add.mock.calls).toEqual([
        [1, { type: "thinking_dropped", reason: "prefix_binding_mismatch", site: "fork" }],
      ]);
    } finally {
      add.mockRestore();
    }
  });

  it("carries the turn's Strategy 1 intent", async () => {
    const chatFn = vi.fn<LlmProvider["chat"]>(async () => textResponse("ok"));
    const provider = providerThat(chatFn);

    await synthesizeDegradedReply({ ...baseDeps(), provider });

    expect(chatFn.mock.calls[0]?.[0].clearToolResults).toEqual(baseDeps().clearToolResults);
  });

  it("falls back to the fixed string when the chat call rejects with an error", async () => {
    const provider = providerThat(async () => {
      throw new Error("provider down");
    });
    const result = await synthesizeDegradedReply({ ...baseDeps(), provider });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/trouble generating/i);
  });

  it("falls back when the chat call refuses (RefusalError)", async () => {
    const provider = providerThat(async () => {
      throw new RefusalError("model refused synthesis");
    });
    const result = await synthesizeDegradedReply({
      ...baseDeps(),
      subtype: "stuck_loop",
      provider,
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/trouble generating/i);
  });

  it("falls back when the synthesis stops on a refusal, whatever text came before it", async () => {
    const provider = providerThat(async () => ({
      ...textResponse("I was asked to help with"),
      stopReason: "refusal" as const,
    }));
    const deps = baseDeps();
    const result = await synthesizeDegradedReply({ ...deps, provider });
    expect(result).toEqual({ text: degradedReplyText("stuck_loop"), ok: false });
    expect(deps.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade.synthesis",
        ok: false,
        fallback: "refusal",
      }),
      expect.any(String),
    );
  });

  it("names the context overflow in the synthesis instruction so the reply can explain it", async () => {
    const chatFn = vi.fn<LlmProvider["chat"]>(async () => textResponse("ok"));
    const provider: LlmProvider = {
      name: "synth-test",
      chat: chatFn,
      chatStream: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };
    await synthesizeDegradedReply({
      ...baseDeps(),
      subtype: "context_overflow",
      reason: "request exceeded the model's context window",
      provider,
    });
    expect(instructionSent(chatFn)).toMatch(/context window/i);
  });

  it("uses the overflow-specific fixed string when subtype is context_overflow and synthesis fails", async () => {
    // The synthesis call re-sends the history that just overflowed; when it
    // overflows again the provider answers with no content, which is the
    // empty-text fallback rather than a throw.
    const provider = providerThat(async () => ({
      content: [],
      stopReason: "context_overflow" as const,
      model: "test-model",
      usage: { inputTokens: 900_000, outputTokens: 0 },
    }));
    const result = await synthesizeDegradedReply({
      ...baseDeps(),
      subtype: "context_overflow",
      reason: "request exceeded the model's context window",
      provider,
    });
    expect(result.ok).toBe(false);
    expect(result.text).toBe(degradedReplyText("context_overflow"));
    expect(result.text).toContain("/new");
  });

  it("uses the refusal-specific fixed string when subtype is refusal and synthesis fails", async () => {
    const provider = providerThat(async () => {
      throw new Error("boom");
    });
    const result = await synthesizeDegradedReply({
      ...baseDeps(),
      subtype: "refusal",
      reason: "model returned a policy refusal",
      provider,
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/declined/i);
  });

  it("falls back on wall-clock timeout — does not extend the user's wait", async () => {
    const result = await synthesizeDegradedReply({
      ...baseDeps(),
      provider: hangingProvider(),
      timeoutMs: 25,
    });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/trouble generating/i);
  });

  it("aborts the synthesis request when the cap fires", async () => {
    const provider = hangingProvider();
    await synthesizeDegradedReply({ ...baseDeps(), provider, timeoutMs: 25 });

    const options = expectDefined(vi.mocked(provider.chat).mock.calls[0], "chat call")[1];
    expect(options?.signal?.aborted).toBe(true);
  });

  it("falls back when the chat call returns empty text content", async () => {
    const provider = providerThat(async () => textResponse("   "));
    const result = await synthesizeDegradedReply({ ...baseDeps(), provider });
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/trouble generating/i);
  });

  it("emits agent.degrade.synthesis telemetry with ok and token counts on success", async () => {
    const log = fakeLogger();
    const provider = providerThat(async () =>
      textResponse("done", { inputTokens: 250, outputTokens: 18 }),
    );
    await synthesizeDegradedReply({ ...baseDeps(), provider, log });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade.synthesis",
        subtype: "stuck_loop",
        ok: true,
        tokensIn: 250,
        tokensOut: 18,
      }),
      expect.any(String),
    );
  });

  it("emits agent.degrade.synthesis telemetry with ok: false on failure", async () => {
    const log = fakeLogger();
    const provider = providerThat(async () => {
      throw new Error("upstream 500");
    });
    await synthesizeDegradedReply({ ...baseDeps(), provider, log });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade.synthesis",
        subtype: "stuck_loop",
        ok: false,
        fallback: "error",
      }),
      expect.any(String),
    );
  });

  it("tags the fallback reason as 'protocol' on a ProviderProtocolError", async () => {
    // Unreachable in practice with tool calls disabled (no tool-arg JSON
    // to fail parsing), but the telemetry contract maps the error class
    // to this tag, so pin it.
    const log = fakeLogger();
    const provider = providerThat(async () => {
      throw new ProviderProtocolError("malformed tool-arg JSON", new SyntaxError("x"));
    });
    await synthesizeDegradedReply({ ...baseDeps(), provider, log });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade.synthesis",
        ok: false,
        fallback: "protocol",
      }),
      expect.any(String),
    );
  });

  it("tags the fallback reason as 'timeout' when the cap fires", async () => {
    const log = fakeLogger();
    await synthesizeDegradedReply({
      ...baseDeps(),
      provider: hangingProvider(),
      log,
      timeoutMs: 25,
    });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent.degrade.synthesis",
        ok: false,
        fallback: "timeout",
      }),
      expect.any(String),
    );
  });

  it("does not throw on any failure path — degrade-the-degrade is forbidden", async () => {
    // The orchestrator treats this call as best-effort; throwing here
    // would propagate up and fail the whole turn after the loop already
    // decided to degrade gracefully.
    const failingProvider = providerThat(async () => {
      throw new Error("anything");
    });
    await expect(
      synthesizeDegradedReply({ ...baseDeps(), provider: failingProvider }),
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
  });

  it("renders subtype-specific reason text in the instruction", async () => {
    const chatFn = vi.fn<LlmProvider["chat"]>(async () => textResponse("ok"));
    const provider: LlmProvider = {
      name: "synth-test",
      chat: chatFn,
      chatStream: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };
    await synthesizeDegradedReply({
      ...baseDeps(),
      subtype: "stream_truncation",
      reason: "streamed tool-call arguments could not be parsed",
      provider,
    });
    expect(instructionSent(chatFn)).toMatch(/truncated/i);
  });

  it("renders the iteration-cap reason text for null subtype + iteration_cap reason", async () => {
    const chatFn = vi.fn<LlmProvider["chat"]>(async () => textResponse("ok"));
    const provider: LlmProvider = {
      name: "synth-test",
      chat: chatFn,
      chatStream: vi.fn(),
      countTokens: vi.fn(),
      attachmentLimits: anthropicAttachmentLimits,
    };
    await synthesizeDegradedReply({
      ...baseDeps(),
      subtype: null,
      reason: "iteration_cap",
      provider,
    });
    expect(instructionSent(chatFn)).toMatch(/iteration-count limit/i);
  });
});
