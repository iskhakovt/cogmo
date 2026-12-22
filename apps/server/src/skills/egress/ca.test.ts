import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateEgressCa, isEgressCaSecret } from "./ca.js";

describe("the egress ca", () => {
  it("generates a certificate that can sign", async () => {
    const { cert, key } = await generateEgressCa();

    expect(new X509Certificate(cert)).toMatchObject({ ca: true });
    expect(key).toContain("PRIVATE KEY");
  });

  it("has names of its own among the secrets", () => {
    expect(isEgressCaSecret("egress-ca/1")).toBe(true);
    expect(isEgressCaSecret("egress-ca/12")).toBe(true);
    expect(isEgressCaSecret("weather_key")).toBe(false);
    expect(isEgressCaSecret("egress-ca/weather")).toBe(false);
  });
});
