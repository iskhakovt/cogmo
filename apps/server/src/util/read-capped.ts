import { logger } from "../logger.js";
import { describeError } from "./describe-error.js";

/** A response body as UTF-8 text: all of it, or its first `cap` bytes. */
export type CappedBody = { kind: "whole"; text: string } | { kind: "truncated"; text: string };

/**
 * Read a response body, stopping at `cap` bytes. Counting while streaming
 * abandons an oversized body as soon as it crosses the line, rather than
 * buffering it in full and measuring afterwards. A truncated body keeps its
 * first `cap` bytes, less a character the cut splits. A failing stream
 * throws.
 */
export async function readCapped(response: Response, cap: number): Promise<CappedBody> {
  const reader = response.body?.getReader();
  if (!reader) return { kind: "whole", text: "" };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { kind: "whole", text: decode(chunks, total, false) };
      if (total + value.byteLength > cap) {
        chunks.push(value.subarray(0, cap - total));
        // The head is already read; a source that fails to stop changes
        // nothing about it, so the cancel's outcome is logged, not returned.
        await reader.cancel().catch((e: unknown) => {
          logger.debug({ err: describeError(e) }, "readCapped: cancelling a cut body failed");
        });
        return { kind: "truncated", text: decode(chunks, cap, true) };
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

/** `cut`: the bytes end mid-stream, so a trailing partial character is dropped. */
function decode(chunks: ReadonlyArray<Uint8Array>, length: number, cut: boolean): string {
  return new TextDecoder().decode(Buffer.concat(chunks, length), { stream: cut });
}
