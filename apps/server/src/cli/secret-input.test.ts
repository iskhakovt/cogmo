import { PassThrough, Readable } from "node:stream";
import { err, ok } from "neverthrow";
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
  ])("reads %j as %j", async (piped, value) => {
    expect(await readSecretValue(Readable.from([Buffer.from(piped)]))).toEqual(ok(value));
  });

  it("reads a character that arrives in two pieces", async () => {
    const pieces = [Buffer.from([0xc3]), Buffer.from([0xa9])];
    expect(await readSecretValue(Readable.from(pieces))).toEqual(ok("é"));
  });

  it("reads nothing from a pipe that is closed", async () => {
    expect(await readSecretValue(Readable.from([]))).toEqual(ok(""));
  });

  it.each(["\ufeffsk-1", "sk-1"])("refuses %j in UTF-16", async (value) => {
    const utf16 = Buffer.from(value, "utf16le");
    expect(await readSecretValue(Readable.from([utf16]))).toEqual(err({ kind: "not_text" }));
  });

  it("refuses a terminal at once, reading nothing", async () => {
    const terminal = Object.assign(new PassThrough(), { isTTY: true });
    terminal.write("sk-1\n");
    expect(await readSecretValue(terminal)).toEqual(err({ kind: "terminal" }));
    expect(String(terminal.read())).toBe("sk-1\n");
  });
});
