import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../db/index.js";
import { resolveToolKeys } from "./tool-keys.js";

const FAKE_TX = { __mockTx: true } as never;
const runInTx: Transactor = (cb) => cb(FAKE_TX);
const ENV = { tavilyKey: "env-tavily", openrouterKey: "env-openrouter" };

function resolve(rows: Record<string, string>, fallback = ENV) {
  const getSecret = vi.fn(async (_tx: unknown, name: string) => rows[name]);
  return resolveToolKeys({ runInTx, secretsStore: { getSecret } }, fallback);
}

describe("resolveToolKeys", () => {
  it("shares the key of the LLM provider named openrouter, ahead of an older row", async () => {
    expect(
      await resolve({
        tavily_api_key: "db-tavily",
        "llm_provider:openrouter": "db-provider",
        openrouter_api_key: "db-older",
      }),
    ).toEqual({ tavilyKey: "db-tavily", openrouterKey: "db-provider" });
  });

  it("reads openrouter_api_key when no such provider has a key", async () => {
    expect((await resolve({ openrouter_api_key: "db-older" })).openrouterKey).toBe("db-older");
  });

  it("falls back to the env", async () => {
    expect(await resolve({})).toEqual(ENV);
  });

  it("ignores an image provider named openrouter or an LLM provider named tavily", async () => {
    expect(
      await resolve({ "image_provider:openrouter": "image", "llm_provider:tavily": "llm" }),
    ).toEqual(ENV);
  });
});
