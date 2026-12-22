import type { Readable, Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { isCancel, password } from "@clack/prompts";
import { err, ok, type Result } from "neverthrow";
import type { ReadValueError } from "../secrets/replace-secret.js";

/** Long enough for the rest of a paste to arrive after its first line. */
const PASTE_SETTLE_MS = 100;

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
    return ok(text.replace(/\r?\n$/, ""));
  } catch {
    return err({ kind: "not_text" });
  }
}

async function ask(
  name: string,
  input: Input,
  prompts: Writable,
): Promise<Result<string, ReadValueError>> {
  let typed = "";
  const record = (chunk: Buffer | string) => {
    typed += chunk.toString();
  };
  input.on("data", record);
  const value = await password({
    message: `New value for "${name}" (not shown as you type):`,
    mask: "",
    input,
    output: prompts,
  });
  // The prompt ends at the first line break. Take in what a paste has after
  // it, still unshown, so that it doesn't reach the shell.
  input.setRawMode?.(true);
  input.resume();
  await setTimeout(PASTE_SETTLE_MS);
  input.pause();
  input.setRawMode?.(false);
  input.off("data", record);

  if (isCancel(value)) return err({ kind: "cancelled" });
  if (/[\r\n]+[^\r\n]/.test(typed)) return err({ kind: "several_lines" });
  // An empty line resolves to no string at all.
  return ok(value ?? "");
}
