import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMock } from "@copilotkit/aimock";
import { afterEach, describe, expect, it } from "vitest";
import { expectDefined } from "./assertions.js";
import { maskSignatureIds, RecordingLLMock } from "./llmock-signature.js";

const ID = "3f2b8c1a-5d4e-4f60-9a7b-0123456789ab";
const ZEROS = "00000000-0000-0000-0000-000000000000";
/** Bytes on both sides that are not valid UTF-8, as a real signature's are. */
const signatureWith = (id: string) =>
  Buffer.concat([Buffer.from([0x12, 0xff, 0x80]), Buffer.from(id), Buffer.from([0xc3, 0xfe])]);
const SIGNATURE = signatureWith(ID).toString("base64");
const MASKED = signatureWith(ZEROS).toString("base64");

const file = (response: object) =>
  JSON.stringify({ fixtures: [{ match: { userMessage: ID }, response }] }, null, 2);

describe("maskSignatureIds", () => {
  it.each([
    ["a response's signature", (s: string) => ({ content: "hi", reasoningSignature: s })],
    ["redacted thinking", (s: string) => ({ redactedThinking: ["AAAA", s] })],
  ])("zeroes the id in %s and changes nothing else", (_, response) => {
    expect(maskSignatureIds(file(response(SIGNATURE)))).toBe(file(response(MASKED)));
  });

  it("returns a file without such an id as it was written", () => {
    const text = `${file({ content: SIGNATURE, reasoningSignature: "c2lnbmF0dXJl" })}\n`;
    expect(maskSignatureIds(text)).toBe(text);
  });
});

describe("RecordingLLMock", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  it("serves the original signature while recording, and the saved recording replays masked", async () => {
    const upstream = new LLMock({ port: 0 });
    upstream.addFixture({
      match: { userMessage: "hello" },
      response: { content: "hi", reasoning: "thinking", reasoningSignature: SIGNATURE },
    });
    await upstream.start();
    cleanups.push(() => upstream.stop());
    const cassette = mkdtempSync(join(tmpdir(), "llmock-signature-"));
    cleanups.push(() => rmSync(cassette, { recursive: true }));

    const recorder = new RecordingLLMock({ port: 0 }, { anthropic: upstream.url }, cassette);
    await recorder.start();
    const ask = async (mock: LLMock) => {
      const response = await fetch(`${mock.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "test" },
        body: JSON.stringify({
          model: "claude-sonnet-5",
          max_tokens: 100,
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      return response.text();
    };
    const [proxied, replayed] = [await ask(recorder), await ask(recorder)];
    await recorder.stop();

    expect(proxied).toContain(SIGNATURE);
    expect(replayed).toContain(SIGNATURE);
    const files = readdirSync(cassette);
    expect(files).toHaveLength(1);
    const saved = readFileSync(join(cassette, expectDefined(files[0], "recording")), "utf8");
    expect(saved).toContain(MASKED);
    expect(saved).not.toContain(SIGNATURE);

    const replayer = new LLMock({ port: 0, strict: true });
    replayer.loadFixtureDir(cassette);
    await replayer.start();
    cleanups.push(() => replayer.stop());
    expect(await ask(replayer)).toContain(MASKED);
  });
});
