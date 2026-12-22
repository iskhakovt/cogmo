import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { err, ok, type Result } from "neverthrow";
import type { ReadValueError } from "../secrets/replace-secret.js";

/**
 * A secret's value from what is piped in, without the line break `echo` or a
 * file ends with. A terminal is refused: it would show what is typed.
 */
export async function readSecretValue(
  input: Readable & { isTTY?: boolean },
): Promise<Result<string, ReadValueError>> {
  if (input.isTTY === true) return err({ kind: "terminal" });
  const bytes = await buffer(input);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // UTF-16 without a byte-order mark decodes, with a NUL for every other byte.
    if (text.includes("\0")) return err({ kind: "not_text" });
    return ok(text.replace(/\r?\n$/, ""));
  } catch {
    return err({ kind: "not_text" });
  }
}
