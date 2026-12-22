/**
 * Pins the Hindsight auth probe's premise against the pinned image:
 * `ApiKeyTenantExtension` guards the bank list.
 */
import { describe, expect, inject, it } from "vitest";
import { BootCheckError, checkHindsightAuth, independentProbeContext } from "./checks.js";

const probeDeps = { fetch, ...independentProbeContext() };

describe("checkHindsightAuth — real Hindsight with ApiKeyTenantExtension", () => {
  it("passes with the configured key", async () => {
    await expect(
      checkHindsightAuth(probeDeps, inject("hindsightUrl"), inject("hindsightApiKey")),
    ).resolves.toBeUndefined();
  });

  it("rejects a key the server does not hold", async () => {
    await expect(
      checkHindsightAuth(probeDeps, inject("hindsightUrl"), "wrong-key"),
    ).rejects.toThrow(BootCheckError);
  });
});
