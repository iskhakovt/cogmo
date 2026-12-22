import { PassThrough, Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { readSecretValue } from "./secret-input.js";

describe("readSecretValue", () => {
  it.each([
    ["sk-1", "sk-1"],
    ["sk-1\n", "sk-1"],
    ["sk-1\r\n", "sk-1"],
    ["line 1\nline 2\n\n", "line 1\nline 2\n"],
    [" sk-1 ", " sk-1 "],
    ["\n", ""],
  ])("reads %j from a pipe as %j, prompting for nothing", async (piped, value) => {
    const prompts = new PassThrough();
    expect(await readSecretValue("key", Readable.from([Buffer.from(piped)]), prompts)).toBe(value);
    expect(prompts.read()).toBeNull();
  });

  it("reads nothing from a pipe that is closed", async () => {
    expect(await readSecretValue("key", Readable.from([]), new PassThrough())).toBe("");
  });

  /** A terminal the keys are typed on, one at a time, and what it showed at each. */
  async function typed(keys: ReadonlyArray<string>) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input });
    const prompts = new PassThrough();
    const reading = readSecretValue("key", input, prompts);
    const shown: string[] = [];
    for (const key of keys) {
      await setImmediate();
      input.write(key);
      await setImmediate();
      shown.push(String(prompts.read() ?? ""));
    }
    return { value: await reading, shown };
  }

  it("asks on a terminal, showing neither the value nor its length", async () => {
    const { value, shown } = await typed(["Q", "Z", "Q", "\r"]);
    expect(value).toBe("QZQ");
    const screen = shown.join("");
    expect(screen).toContain('New value for "key"');
    expect(screen).not.toMatch(/[QZ▪•*]/);
  });

  it("reads an empty line on a terminal as empty, and a cancel as null", async () => {
    expect((await typed(["\r"])).value).toBe("");
    expect((await typed(["Q", "\u0003"])).value).toBeNull();
  });
});
