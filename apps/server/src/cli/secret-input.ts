import type { Readable, Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { isCancel, password } from "@clack/prompts";

/**
 * A secret's value from `input`: a terminal is asked, showing nothing of what
 * is typed, not even its length; anything else is read to its end, without the
 * line break `echo` or a file ends with. Null when the operator cancels.
 */
export async function readSecretValue(
  name: string,
  input: Readable & { isTTY?: boolean },
  prompts: Writable,
): Promise<string | null> {
  if (input.isTTY !== true) return (await text(input)).replace(/\r?\n$/, "");
  const value = await password({
    message: `New value for "${name}" (not shown as you type):`,
    mask: "",
    input,
    output: prompts,
  });
  // An empty line resolves to no string at all.
  return isCancel(value) ? null : (value ?? "");
}
