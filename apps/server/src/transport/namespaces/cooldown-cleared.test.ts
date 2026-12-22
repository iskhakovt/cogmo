import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { logger } from "../../logger.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { emitCooldownClearedIfAny } from "./cooldown-cleared.js";

const PRIOR = {
  lastErroredAt: "2026-05-19T11:00:00.000Z",
  cooldownSeconds: 60,
  consecutiveFailures: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("emitCooldownClearedIfAny", () => {
  it("resolves when the publisher fails, and logs the failure without its text", async () => {
    const publisher = mock<EventPublisher>();
    publisher.send.mockRejectedValue(new TypeError("fetch failed: SENTINEL"));
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    await expect(
      emitCooldownClearedIfAny(publisher, PRIOR, "c1", "user_repair"),
    ).resolves.toBeUndefined();

    expect(publisher.send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        conversationId: "c1",
        clearedBy: "user_repair",
        err: expect.objectContaining({ name: "TypeError" }),
      }),
      "cooldown cleared, but its telemetry event was not sent",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SENTINEL");
  });
});
