/** An Anthropic Messages endpoint a test scripts, for a `cogmo` process of its own. */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type StubAnswer =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; input: unknown }
  /** Never answered: the call is in flight until its process dies. */
  | { kind: "hold" };

export interface ModelStub {
  url: string;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

function streamAnswer(response: ServerResponse, answer: Exclude<StubAnswer, { kind: "hold" }>) {
  const send = (type: string, data: object) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const [block, delta, stopReason] =
    answer.kind === "text"
      ? [{ type: "text", text: "" }, { type: "text_delta", text: answer.text }, "end_turn"]
      : [
          { type: "tool_use", id: "toolu_stub", name: answer.name, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(answer.input) },
          "tool_use",
        ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", {
    message: {
      id: "msg_stub",
      type: "message",
      role: "assistant",
      model: "stub-model",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  });
  send("content_block_start", { index: 0, content_block: block });
  send("content_block_delta", { index: 0, delta });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  send("message_stop", {});
  response.end();
}

/** Start the stub; `answer` reads each streamed request's raw body. */
export async function startModelStub(answer: (body: string) => StubAnswer): Promise<ModelStub> {
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    if (request.url?.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 100 }));
      return;
    }
    const given = answer(body);
    if (given.kind !== "hold") streamAnswer(response, given);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port assigned");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
