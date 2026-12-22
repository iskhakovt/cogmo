import { afterAll, afterEach, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await temporal?.close();
});

it("names the leftover INNGEST_* settings once the cutover is done", async () => {
  vi.stubEnv("INNGEST_EVENT_KEY", "PLANTED");
  const info = vi.spyOn(logger, "info");
  const warn = vi.spyOn(logger, "warn");

  const app = await bootstrap({
    providerOverride: new AnthropicProvider("test-key", fileLlmockUrl()),
  });
  temporal = app.orchestration.temporal;

  const [cutover] = await db.select().from(orchestrationCutovers);
  expect(expectDefined(cutover, "the cutover row").status).toBe("done");
  const warned = warn.mock.calls.findIndex(([, message]) => message?.startsWith("INNGEST_*"));
  expect(warn.mock.calls[warned]?.[0]).toEqual({ settings: ["INNGEST_EVENT_KEY"] });
  const rearmed = info.mock.calls.findIndex(([, message]) => message === "cutover re-arm done");
  expect(expectDefined(warn.mock.invocationCallOrder[warned], "the warning")).toBeGreaterThan(
    expectDefined(info.mock.invocationCallOrder[rearmed], "the re-arm's log line"),
  );
});
