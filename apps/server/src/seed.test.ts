import { afterEach, describe, expect, it, vi } from "vitest";
import { seed } from "./seed.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("seed", () => {
  it("refuses SANDBOX_BACKEND=daytona before connecting", async () => {
    vi.stubEnv("SANDBOX_BACKEND", "daytona");
    // Nothing listens on port 1, so a connection attempt fails with a
    // different error.
    vi.stubEnv("DATABASE_URL", "postgresql://cogmo@127.0.0.1:1/cogmo");

    await expect(seed()).rejects.toThrow(
      "SANDBOX_BACKEND: the only sandbox backend is local-docker",
    );
  });
});
