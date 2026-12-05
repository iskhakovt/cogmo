import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseBody } from "./key-rules.js";

const Schema = z.object({ Image: z.string() });

/** `{"Image":"alpine","Unknown":{"a":{"a":…leaf…}}}`, `depth` objects deep. */
function deepBody(depth: number, leaf: string): Buffer {
  return Buffer.from(
    `{"Image":"alpine","Unknown":${'{"a":'.repeat(depth)}${leaf}${"}".repeat(depth)}}`,
  );
}

describe("parseBody: a key outside the allowlist", () => {
  it("denies a non-zero value nested 100,000 objects deep", () => {
    const r = parseBody(deepBody(100_000, "1"), Schema);

    expect(r._unsafeUnwrapErr()).toEqual({
      kind: "denied",
      message: "Unknown is not allowed by the Cogmo proxy",
    });
  });

  it("drops a zero value nested 100,000 objects deep", () => {
    const r = parseBody(deepBody(100_000, "null"), Schema);

    expect(r._unsafeUnwrap()).toEqual({ Image: "alpine" });
  });
});
