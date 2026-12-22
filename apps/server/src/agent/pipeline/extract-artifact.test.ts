import { describe, expect, it, vi } from "vitest";
import { anthropicAttachmentLimits } from "../../llm/attachment-limits.js";
import type { LlmProvider } from "../../llm/provider.js";
import { expectDefined } from "../../test/assertions.js";
import { extractStageArtifact } from "./extract-artifact.js";
import { pipelineRuns } from "./store/schema.js";

const SCHEMA = {
  type: "object",
  required: ["title", "hours"],
  properties: { title: { type: "string" }, hours: { type: "number" } },
};

function providerReplying(...texts: string[]): LlmProvider & { chat: ReturnType<typeof vi.fn> } {
  const chat = vi.fn();
  for (const text of texts) {
    chat.mockResolvedValueOnce({
      content: [{ type: "text", text }],
      stopReason: "end_turn",
      model: "test-model",
      usage: { inputTokens: 1, outputTokens: 1 },
    });
  }
  return {
    name: "test",
    chat,
    chatStream: vi.fn(),
    countTokens: vi.fn(),
    attachmentLimits: anthropicAttachmentLimits,
  };
}

const base = {
  finalText: "Fix login, about 3 hours.",
  model: "test-model",
  stageId: "gather-context",
};

describe("extractStageArtifact", () => {
  it("returns null without an LLM call when the stage declares no output", async () => {
    const provider = providerReplying();
    const result = await extractStageArtifact({ ...base, output: undefined, provider });
    expect(result._unsafeUnwrap()).toBeNull();
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it("uses the final reply verbatim for a text output", async () => {
    const provider = providerReplying();
    const result = await extractStageArtifact({ ...base, output: { kind: "text" }, provider });
    expect(result._unsafeUnwrap()).toEqual({ kind: "text", text: "Fix login, about 3 hours." });
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it("extracts a schema-valid json artifact from a prompted reply, without provider structured output", async () => {
    // User-shaped schemas are not strict-mode compatible, so the schema rides
    // in the prompt and ajv does the checking.
    const provider = providerReplying('```json\n{"title":"Fix login","hours":3}\n```');
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: SCHEMA },
      provider,
    });
    expect(result._unsafeUnwrap()).toEqual({
      kind: "json",
      value: { title: "Fix login", hours: 3 },
    });
    const params = expectDefined(provider.chat.mock.calls[0], "chat call")[0];
    expect(params.responseFormat).toBeUndefined();
    expect(params.tools).toBeUndefined();
    expect(JSON.stringify(params.messages)).toContain('\\"required\\":[\\"title\\",\\"hours\\"]');
  });

  it("extracts against a schema declaring draft 2020-12", async () => {
    const provider = providerReplying('{"title":"Fix login","hours":3}');
    const result = await extractStageArtifact({
      ...base,
      output: {
        kind: "json",
        schema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...SCHEMA },
      },
      provider,
    });
    expect(result._unsafeUnwrap()).toEqual({
      kind: "json",
      value: { title: "Fix login", hours: 3 },
    });
  });

  it("compiles a schema carrying an $id on every extraction", async () => {
    const schema = { ...SCHEMA, $id: "issue-summary" };
    for (let i = 0; i < 2; i++) {
      const provider = providerReplying('{"title":"Fix login","hours":3}');
      const result = await extractStageArtifact({
        ...base,
        output: { kind: "json", schema },
        provider,
      });
      expect(result.isOk()).toBe(true);
    }
  });

  it("retries once with the validation errors fed back", async () => {
    const provider = providerReplying('{"title":"Fix login"}', '{"title":"Fix login","hours":3}');
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: SCHEMA },
      provider,
    });
    expect(result.isOk()).toBe(true);
    expect(provider.chat).toHaveBeenCalledTimes(2);
    const retry = expectDefined(provider.chat.mock.calls[1], "retry call")[0];
    const feedback = retry.messages.at(-1);
    expect(feedback?.role).toBe("user");
    expect(feedback?.content).toContain("must have required property 'hours'");
  });

  it("fails with the last attempt's validation detail once the retry is spent", async () => {
    // The two attempts fail differently, so the detail proves which one is reported.
    const provider = providerReplying("not json", '{"title":"Fix login","hours":"three"}');
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: SCHEMA },
      provider,
    });
    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "artifact_invalid",
      detail: "/hours must be number",
    });
    expect(provider.chat).toHaveBeenCalledTimes(2);
  });

  const nested = `{"title":"a","hours":${"[".repeat(20_000)}${"]".repeat(20_000)}}`;
  const unstorable = [
    {
      name: "a null character",
      reply: String.raw`{"title":"a\u0000b","hours":3}`,
      detail: "the JSON holds a null character",
    },
    {
      name: "a null character in a nested key",
      reply: String.raw`{"title":"a","hours":3,"more":[{"\u0000":1}]}`,
      detail: "the JSON holds a null character",
    },
    {
      name: "JSON nested too deeply",
      reply: nested,
      detail: "the JSON nests more than 1000 levels deep",
    },
  ];

  it.each(unstorable)("refuses $name after one correction", async ({ reply, detail }) => {
    const provider = providerReplying(reply, reply);
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: SCHEMA },
      provider,
    });
    expect(result._unsafeUnwrapErr()).toEqual({ kind: "artifact_invalid", detail });
    expect(provider.chat).toHaveBeenCalledTimes(2);
  });

  it.each(unstorable)("takes the correction of $name", async ({ reply }) => {
    const provider = providerReplying(reply, '{"title":"Fix login","hours":3}');
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: SCHEMA },
      provider,
    });
    expect(result._unsafeUnwrap()).toEqual({
      kind: "json",
      value: { title: "Fix login", hours: 3 },
    });
  });

  it("validates and returns an unpaired surrogate as the column stores it", async () => {
    const schema = { type: "object", properties: { "\ufffd": { type: "number" } } };
    const provider = providerReplying(
      String.raw`{"\ufffd":3,"\ud800":"wrong"}`,
      String.raw`{"\ufffd":3,"title":"\ud83d"}`,
    );
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema },
      provider,
    });
    expect(result._unsafeUnwrap()).toEqual({
      kind: "json",
      value: { "\ufffd": 3, title: "\ufffd" },
    });
    expect(provider.chat).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "a __proto__ key", reply: '{"__proto__":1,"title":"a"}' },
    { name: "keys that merge once repaired", reply: String.raw`{"\ud800":1,"\ufffd":"a"}` },
    { name: "nested __proto__ and surrogates", reply: String.raw`{"a":{"__proto__":["\ud83d"]}}` },
    { name: "an overflowing number and a negative zero", reply: '{"a":1e999,"b":-0}' },
  ])("returns $name as the column reads it back", async ({ reply }) => {
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: { type: "object" } },
      provider: providerReplying(reply),
    });
    const artifact = expectDefined(result._unsafeUnwrap(), "artifact");
    const column = pipelineRuns.stageOutputs;
    const stored = column.mapFromDriverValue(
      JSON.parse(String(column.mapToDriverValue({ gather: artifact }))),
    );
    expect(JSON.stringify({ gather: artifact })).toBe(JSON.stringify(stored));
    expect({ gather: artifact }).toStrictEqual(stored);
  });

  it("counts a schema's properties without the __proto__ key the column drops", async () => {
    const provider = providerReplying('{"__proto__":1,"a":2}', '{"a":1,"b":2}');
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: { type: "object", minProperties: 2 } },
      provider,
    });
    expect(result._unsafeUnwrap()).toEqual({ kind: "json", value: { a: 1, b: 2 } });
  });

  it("keeps a null character's escape spelled out as text", async () => {
    const provider = providerReplying(String.raw`{"title":"\\u0000","hours":3}`);
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: SCHEMA },
      provider,
    });
    expect(result._unsafeUnwrap()).toEqual({
      kind: "json",
      value: { title: String.raw`\u0000`, hours: 3 },
    });
  });

  it("reports a schema that can't be compiled instead of throwing", async () => {
    const provider = providerReplying();
    const result = await extractStageArtifact({
      ...base,
      output: {
        kind: "json",
        schema: { type: "object", properties: { owner: { $ref: "#/$defs/missing" } } },
      },
      provider,
    });
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "artifact_invalid" });
    expect(result._unsafeUnwrapErr().detail).toContain("can't be compiled");
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it("refuses a non-object top-level schema without calling the provider", async () => {
    const provider = providerReplying();
    const result = await extractStageArtifact({
      ...base,
      output: { kind: "json", schema: { type: "array" } },
      provider,
    });
    expect(result._unsafeUnwrapErr().detail).toContain('top-level "type": "object"');
    expect(provider.chat).not.toHaveBeenCalled();
  });
});
