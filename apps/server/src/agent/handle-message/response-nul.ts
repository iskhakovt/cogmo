import { err, ok, Result } from "neverthrow";
import { match } from "ts-pattern";
import type { ChatStreamFrame, ContentBlock, LlmResponse, ResponseMeta } from "../../llm/types.js";
import { hasNul, textWithoutNul, withoutNul } from "../../util/without-nul.js";

/**
 * Where a response held a NUL it can't keep. Replacing one there is not
 * one-to-one: two ids or two keys could become one, and a thinking block's
 * signature would no longer match its text.
 */
export interface NulRefusal {
  kind: "nul_refused";
  field: "tool_id" | "tool_name" | "tool_input_key" | "thinking" | "metadata";
}

/**
 * The NUL rule for what a provider returns (design/turn-workflow.md →
 * Activities → `llmIteration`): a NUL in visible text and in a string value of
 * a tool's input becomes U+FFFD; one anywhere else, structural or signed, is
 * refused. A frame with no NUL is returned as it is.
 */
export function frameWithoutNul(frame: ChatStreamFrame): Result<ChatStreamFrame, NulRefusal> {
  return match(frame)
    .returnType<Result<ChatStreamFrame, NulRefusal>>()
    .with({ type: "text_delta" }, (delta) =>
      ok(hasNul(delta.text) ? { ...delta, text: textWithoutNul(delta.text) } : delta),
    )
    .with({ type: "thinking_delta" }, (delta) =>
      hasNul(delta.thinking) || hasNul(delta.signature) ? refused("thinking") : ok(delta),
    )
    .with({ type: "tool_start" }, (start) => toolCall(start))
    .with({ type: "done" }, (done) => meta(done.meta).map(() => done))
    .exhaustive();
}

/** {@link frameWithoutNul}'s rule over a whole response. */
export function responseWithoutNul(response: LlmResponse): Result<LlmResponse, NulRefusal> {
  return meta(response)
    .andThen(() => Result.combine(response.content.map(blockWithoutNul)))
    .map((content) =>
      content.every((block, i) => block === response.content[i])
        ? response
        : { ...response, content },
    );
}

function blockWithoutNul(block: ContentBlock): Result<ContentBlock, NulRefusal> {
  return (
    match(block)
      .returnType<Result<ContentBlock, NulRefusal>>()
      .with({ type: "text" }, (text) =>
        ok(hasNul(text.text) ? { ...text, text: textWithoutNul(text.text) } : text),
      )
      .with({ type: "tool_use" }, (use) => toolCall(use))
      .with({ type: "thinking" }, (thinking) =>
        hasNul(thinking.thinking) || hasNul(thinking.signature)
          ? refused("thinking")
          : ok(thinking),
      )
      // Blocks a response does not carry: any NUL in them is refused.
      .with({ type: "tool_result" }, { type: "image" }, { type: "document" }, (other) =>
        Object.values(other).some((field) => typeof field === "string" && hasNul(field))
          ? refused("metadata")
          : ok(other),
      )
      .exhaustive()
  );
}

function toolCall<T extends { id: string; name: string; input: unknown }>(
  call: T,
): Result<T, NulRefusal> {
  if (hasNul(call.id)) return refused("tool_id");
  if (hasNul(call.name)) return refused("tool_name");
  return withoutNul(call.input)
    .mapErr((): NulRefusal => ({ kind: "nul_refused", field: "tool_input_key" }))
    .map((input) => (input === call.input ? call : { ...call, input }));
}

function meta(meta: ResponseMeta): Result<ResponseMeta, NulRefusal> {
  const strings = [
    meta.model,
    ...(meta.inputTransformations ?? []).flatMap(({ type, reason, path }) => [type, reason, path]),
  ];
  return strings.some(hasNul) ? refused("metadata") : ok(meta);
}

function refused<T>(field: NulRefusal["field"]): Result<T, NulRefusal> {
  return err({ kind: "nul_refused", field });
}
