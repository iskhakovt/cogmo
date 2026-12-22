import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { EGRESS_CHILD_MESSAGES } from "./child-protocol.js";

describe("EGRESS_CHILD_MESSAGES", () => {
  it("names every message the process's modules log", async () => {
    const sources = await Promise.all(
      ["child.ts", "proxy.ts", "gate.ts", "pin-tunnel.ts"].map((file) =>
        readFile(new URL(file, import.meta.url), "utf8"),
      ),
    );
    const logged = sources.flatMap((source) =>
      [...source.matchAll(/\blog\.\w+\((?:\s*\{.*\},)?\s*"([^"]+)"/g)].map(
        ([, message]) => message,
      ),
    );
    const calls = sources.flatMap((source) => source.match(/\blog\.\w+\(/g) ?? []);

    expect(logged).toHaveLength(calls.length);
    expect([...logged].sort()).toEqual([...EGRESS_CHILD_MESSAGES].sort());
  });
});
