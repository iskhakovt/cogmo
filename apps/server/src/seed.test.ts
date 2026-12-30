import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("connects to the database DATABASE_URL_FILE names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cogmo-seed-"));
    try {
      const file = join(dir, "database-url");
      writeFileSync(file, "postgresql://cogmo@127.0.0.1:1/from-file\n");
      vi.stubEnv("SANDBOX_BACKEND", undefined);
      vi.stubEnv("DATABASE_URL", "postgresql://cogmo@127.0.0.1:2/from-env");
      vi.stubEnv("DATABASE_URL_FILE", file);

      // Nothing listens on either port; the error names the one it tried.
      await expect(seed()).rejects.toMatchObject({ code: "ECONNREFUSED", port: 1 });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
