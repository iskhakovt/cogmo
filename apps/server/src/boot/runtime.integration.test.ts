import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrizzleHandoverWorkStore } from "../agent/store/handover-work.js";
import { orchestrationCutovers } from "../agent/store/schema.js";
import { db } from "../db/index.js";
import { bootstrap } from "../index.js";
import { AnthropicProvider } from "../llm/anthropic.js";
import { logger } from "../logger.js";
import type { TemporalConnection } from "../temporal/client.js";
import { expectDefined } from "../test/assertions.js";
import { fileLlmockUrl } from "../test/integration-file.js";

/** `bootstrap()` keeps the Temporal connection its boot check opened. */
let temporal: TemporalConnection | undefined;

/** The one leftover setting, whatever the caller's environment holds. */
beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("INNGEST_")) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("INNGEST_EVENT_KEY", "PLANTED");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await temporal?.close();
});

/** The call that named leftover settings, or -1. */
const leftoverWarning = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.findIndex(([, message]) => String(message).startsWith("INNGEST_*"));

function boot() {
  return bootstrap({ providerOverride: new AnthropicProvider("test-key", fileLlmockUrl()) });
}

// Before the boot that completes the cutover, which the file's database keeps.
it("says nothing of leftover settings when the re-arm fails", async () => {
  const warn = vi.spyOn(logger, "warn");
  vi.spyOn(DrizzleHandoverWorkStore.prototype, "listHeldChatTurns").mockRejectedValue(
    new Error("planted re-arm failure"),
  );

  await expect(boot()).rejects.toThrow("planted re-arm failure");

  const [cutover] = await db.select().from(orchestrationCutovers);
  expect(expectDefined(cutover, "the cutover row").status).toBe("rearming");
  expect(leftoverWarning(warn)).toBe(-1);
});

it("names the leftover INNGEST_* settings once the cutover is done", async () => {
  const info = vi.spyOn(logger, "info");
  const warn = vi.spyOn(logger, "warn");

  const app = await boot();
  temporal = app.orchestration.temporal;

  const [cutover] = await db.select().from(orchestrationCutovers);
  expect(expectDefined(cutover, "the cutover row").status).toBe("done");
  const warned = leftoverWarning(warn);
  expect(warn.mock.calls[warned]?.[0]).toEqual({ settings: ["INNGEST_EVENT_KEY"] });
  const rearmed = info.mock.calls.findIndex(([, message]) => message === "cutover re-arm done");
  expect(expectDefined(warn.mock.invocationCallOrder[warned], "the warning")).toBeGreaterThan(
    expectDefined(info.mock.invocationCallOrder[rearmed], "the re-arm's log line"),
  );
});
