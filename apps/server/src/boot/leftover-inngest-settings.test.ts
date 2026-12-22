import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { warnLeftoverInngestSettings } from "./leftover-inngest-settings.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("warnLeftoverInngestSettings", () => {
  it("names every INNGEST_* variable still set in one warning, never a value", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    warnLeftoverInngestSettings({
      INNGEST_SIGNING_KEY_FILE: "/run/secrets/PLANTED",
      INNGEST_BASE_URL: "http://PLANTED:8288",
      INNGEST_ENV: "PLANTED",
      INNGEST_DEV: "",
      TEMPORAL_ADDRESS: "temporal:7233",
    });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { settings: ["INNGEST_BASE_URL", "INNGEST_ENV", "INNGEST_SIGNING_KEY_FILE"] },
      expect.stringContaining("remove them when Inngest is retired"),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PLANTED");
  });

  it("logs nothing when none is set", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    warnLeftoverInngestSettings({ TEMPORAL_ADDRESS: "temporal:7233" });

    expect(warn).not.toHaveBeenCalled();
  });
});
