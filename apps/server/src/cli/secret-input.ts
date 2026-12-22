import { PassThrough, type Readable, type Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { StringDecoder } from "node:string_decoder";
import { setTimeout } from "node:timers/promises";
import { isCancel, password } from "@clack/prompts";
import { err, ok, type Result } from "neverthrow";
import type { ReadValueError } from "../secrets/replace-secret.js";

/** Quiet that ends a paste on a terminal that doesn't mark pastes. */
const PASTE_SETTLE_MS = 100;

/** Bracketed paste: a terminal asked to puts these around what is pasted. */
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const MARK_PASTES = "\u001b[?2004h";
const STOP_MARKING_PASTES = "\u001b[?2004l";

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";

type Input = Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

/**
 * A secret's value from `input`: a terminal is asked, showing nothing of what
 * is typed, not even its length; anything else is read to its end, without the
 * line break `echo` or a file ends with.
 */
export async function readSecretValue(
  name: string,
  input: Input,
  prompts: Writable,
): Promise<Result<string, ReadValueError>> {
  return input.isTTY === true ? ask(name, input, prompts) : decode(await buffer(input));
}

function decode(bytes: Buffer): Result<string, ReadValueError> {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // UTF-16 without a byte-order mark decodes, with a NUL for every other byte.
    if (text.includes("\0")) return err({ kind: "not_text" });
    return ok(text.replace(/\r?\n$/, ""));
  } catch {
    return err({ kind: "not_text" });
  }
}

/**
 * The terminal stays raw, so unshown, from before the prompt until all that was
 * typed or pasted is in: the prompt gets a copy of the keys, and ends at the
 * first line break.
 */
async function ask(
  name: string,
  input: Input,
  prompts: Writable,
): Promise<Result<string, ReadValueError>> {
  const keys = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => keys });
  const decoder = new StringDecoder("utf8");
  let typed = "";
  const take = (chunk: Buffer) => {
    // The prompt never settles on Ctrl-D, so it gets a Ctrl-C.
    const text = decoder.write(chunk).replaceAll(CTRL_D, CTRL_C);
    typed += text;
    keys.write(text);
  };
  input.setRawMode?.(true);
  prompts.write(MARK_PASTES);
  input.on("data", take);
  try {
    const value = await password({
      message: `New value for "${name}" (not shown as you type):`,
      mask: "",
      input: keys,
      output: prompts,
    });
    let before: number;
    do {
      before = typed.length;
      await setTimeout(PASTE_SETTLE_MS);
    } while (!typed.includes(CTRL_C) && (typed.length > before || isPasteOpen(typed)));

    if (isCancel(value) || typed.includes(CTRL_C)) return err({ kind: "cancelled" });
    const lines = typed.replaceAll(PASTE_START, "").replaceAll(PASTE_END, "");
    if (/[\r\n]+[^\r\n]/.test(lines)) return err({ kind: "several_lines" });
    // An empty line resolves to no string at all.
    return ok(value ?? "");
  } finally {
    input.off("data", take);
    input.pause();
    prompts.write(STOP_MARKING_PASTES);
    input.setRawMode?.(false);
  }
}

function isPasteOpen(typed: string): boolean {
  return typed.lastIndexOf(PASTE_START) > typed.lastIndexOf(PASTE_END);
}
