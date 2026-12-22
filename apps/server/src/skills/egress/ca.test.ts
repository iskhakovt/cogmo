import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateEgressCa } from "./ca.js";

describe("the egress ca", () => {
  it("generates a certificate that can sign", async () => {
    const { cert, key } = await generateEgressCa();

    expect(new X509Certificate(cert)).toMatchObject({ ca: true });
    expect(key).toContain("PRIVATE KEY");
  });
});
