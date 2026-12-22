import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { setImmediate, setTimeout } from "node:timers/promises";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { readSecretValue } from "./secret-input.js";

const piped = (bytes: Buffer) => Readable.from([bytes]);

describe("readSecretValue", () => {
  it.each([
    ["sk-1", "sk-1"],
    ["sk-1\n", "sk-1"],
    ["sk-1\r\n", "sk-1"],
    ["line 1\nline 2\n\n", "line 1\nline 2\n"],
    [" sk-1 ", " sk-1 "],
    ["\n", ""],
  ])("reads %j from a pipe as %j, prompting for nothing", async (input, value) => {
    const prompts = new PassThrough();
    expect(await readSecretValue("key", piped(Buffer.from(input)), prompts)).toEqual(ok(value));
    expect(prompts.read()).toBeNull();
  });

  it("reads nothing from a pipe that is closed", async () => {
    expect(await readSecretValue("key", Readable.from([]), new PassThrough())).toEqual(ok(""));
  });

  it.each(["\ufeffsk-1", "sk-1"])("refuses %j piped as UTF-16", async (value) => {
    const utf16 = Buffer.from(value, "utf16le");
    expect(await readSecretValue("key", piped(utf16), new PassThrough())).toEqual(
      err({ kind: "not_text" }),
    );
  });

  /** A terminal the chunks are typed or pasted on, and everything it showed. */
  async function typed(chunks: ReadonlyArray<string | Buffer | { pauseMs: number }>) {
    const setRawMode = vi.fn();
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode });
    const prompts = new PassThrough();
    const reading = readSecretValue("key", input, prompts);
    for (const chunk of chunks) {
      await setImmediate();
      if (typeof chunk === "object" && "pauseMs" in chunk) await setTimeout(chunk.pauseMs);
      else input.write(chunk);
    }
    const value = await reading;
    prompts.end();
    return { value, screen: await text(prompts), unread: input.read(), setRawMode };
  }

  it("asks on a terminal, showing neither the value nor its length", async () => {
    const { value, screen, setRawMode } = await typed(["Q", "Z", "Q", "\r"]);
    expect(value).toEqual(ok("QZQ"));
    expect(screen).toContain('New value for "key"');
    expect(screen).not.toMatch(/[QZ▪•*]/);
    // Raw throughout: a prompt that left it midway would let the rest show.
    expect(setRawMode.mock.calls).toEqual([[true], [false]]);
  });

  it("reads a character that arrives in two pieces", async () => {
    const [first, second] = [Buffer.from([0xc3]), Buffer.from([0xa9])];
    expect((await typed(["Q", first, second, "\r"])).value).toEqual(ok("Qé"));
  });

  it("lets Ctrl-C out of a paste whose end mark never comes", async () => {
    const { value } = await typed(["\u001b[200~QZ1\rQZ2", { pauseMs: 250 }, "\u0003"]);
    expect(value).toEqual(err({ kind: "cancelled" }));
  });

  it("reads a line pasted between a terminal's marks", async () => {
    expect((await typed(["\u001b[200~QZQ\u001b[201~", "\r"])).value).toEqual(ok("QZQ"));
  });

  it.each([
    ["in one piece", ["QZ1\rQZ2\rQZ3\r"]],
    ["in several", ["QZ1\r", "QZ2\r", "QZ3"]],
    ["slowly", ["QZ1\r", { pauseMs: 60 }, "QZ2\r", { pauseMs: 60 }, "QZ3"]],
    [
      "between marks, with a stall",
      ["\u001b[200~QZ1\r", { pauseMs: 250 }, "QZ2\r", { pauseMs: 250 }, "QZ3\u001b[201~"],
    ],
  ])("refuses several lines pasted %s, showing none and leaving none unread", async (_, chunks) => {
    const { value, screen, unread } = await typed(chunks);
    expect(value).toEqual(err({ kind: "several_lines" }));
    expect(screen).not.toContain("QZ");
    expect(unread).toBeNull();
  });

  it("reads an empty line on a terminal as empty, and Ctrl-C or Ctrl-D as a cancel", async () => {
    expect((await typed(["\r"])).value).toEqual(ok(""));
    expect((await typed(["Q", "\u0003"])).value).toEqual(err({ kind: "cancelled" }));
    expect((await typed(["\u0004"])).value).toEqual(err({ kind: "cancelled" }));
  });
});
