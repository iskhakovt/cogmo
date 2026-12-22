import type { Logger } from "pino";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Message, ToolDefinition } from "../llm/types.js";
import { openTranscript, type Transcript, type TranscriptPrefix } from "./transcript.js";
import { baseDigest, TranscriptHasher } from "./transcript-head.js";

const TOOLS: ReadonlyArray<ToolDefinition> = [
  { name: "echo", description: "echo a value", parameters: { type: "object", properties: {} } },
];

function prefix(epoch: TranscriptPrefix["epoch"]): TranscriptPrefix {
  return { system: "sys", tools: TOOLS, epoch };
}

/** A two-message history a turn would open on: an earlier reply, then the turn's own message. */
function history(): Message[] {
  return [
    { role: "assistant", content: [{ type: "text", text: "earlier reply" }] },
    { role: "user", content: "the turn's message" },
  ];
}

function opened(messages: ReadonlyArray<Message>): Transcript {
  return openTranscript(prefix("continued"), { kind: "unchanged", messages }, mock<Logger>());
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function toolResults(id: string): Message {
  return { role: "user", content: [{ type: "tool_result", toolUseId: id, content: "ok" }] };
}

/** The head of a request sending `messages`, chained from scratch. */
function fullChain(messages: ReadonlyArray<Message>) {
  return new TranscriptHasher().head(baseDigest("sys", TOOLS), messages);
}

describe("openTranscript", () => {
  it("opens a rewritten view on an epoch opening", () => {
    const transcript = openTranscript(
      prefix("opened"),
      { kind: "rewritten", messages: history() },
      mock<Logger>(),
    );
    expect(transcript.messages).toEqual(history());
  });

  it("opens an unchanged view on a continued epoch", () => {
    expect(opened(history()).messages).toEqual(history());
  });

  it("throws on a rewritten view under a continued epoch", () => {
    expect(() =>
      openTranscript(
        prefix("continued"),
        { kind: "rewritten", messages: history() },
        mock<Logger>(),
      ),
    ).toThrow("a rewritten view can only open a transcript on an epoch opening");
  });

  it("sanitizes the view as every request sends it, logging the repairs", () => {
    const log = mock<Logger>();
    const stray: Message = {
      role: "user",
      content: [
        { type: "tool_result", toolUseId: "ghost", content: "stray" },
        { type: "text", text: "real text" },
      ],
    };

    const transcript = openTranscript(
      prefix("continued"),
      { kind: "unchanged", messages: [...history(), stray] },
      log,
    );

    expect(transcript.messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: "real text" }],
    });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ repairCount: 1 }),
      "transcript history invariants repaired",
    );
  });

  it("logs nothing when the view needs no repair", () => {
    const log = mock<Logger>();
    openTranscript(prefix("continued"), { kind: "unchanged", messages: history() }, log);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("holds the prefix and its h₀", () => {
    const transcript = opened(history());
    expect(transcript.system).toBe("sys");
    expect(transcript.tools).toEqual(TOOLS);
    expect(transcript.base).toBe(baseDigest("sys", TOOLS));
  });
});

describe("Transcript.request", () => {
  it("sends the prefix and every message, under the head of the full chain", () => {
    const transcript = opened(history());
    transcript.append(assistant("reply"));

    const request = transcript.request();

    const sent = [...history(), assistant("reply")];
    expect(request.system).toBe("sys");
    expect(request.tools).toEqual(TOOLS);
    expect(request.messages).toEqual(sent);
    expect(request.head).toEqual(fullChain(sent));
  });

  it("extends each head to the full chain over its request", () => {
    const transcript = opened(history());
    const first = transcript.request();
    transcript.append(assistant("calls a tool"));
    transcript.append(toolResults("t1"));
    const second = transcript.request();
    transcript.append(assistant("calls another"));
    transcript.append(toolResults("t2"));
    const third = transcript.request();

    expect(first.head).toEqual(fullChain(history()));
    expect(second.head).toEqual(fullChain(second.messages));
    expect(third.head).toEqual(fullChain(third.messages));
    expect(third.head.length).toBe(6);
  });

  it("hands out copies: changing a request's or a read's messages changes no later request", () => {
    const transcript = opened(history());
    const request = transcript.request();
    // Intentionally invalid: the arrays are typed readonly.
    (request.messages as unknown as Message[]).push(assistant("injected"));
    (transcript.messages as unknown as Message[]).push(assistant("injected"));

    expect(transcript.request().messages).toEqual(history());
  });

  it("hands out its head as a copy: changing a request's head changes no later request's", () => {
    const transcript = opened(history());
    const first = transcript.request();
    // Intentionally invalid: the head is typed readonly.
    (first.head as { length: number }).length = 0;
    transcript.append(assistant("reply"));

    const next = transcript.request();

    expect(next.head).toEqual(fullChain(next.messages));
    expect(next.head.length).toBe(history().length + 1);
  });
});
