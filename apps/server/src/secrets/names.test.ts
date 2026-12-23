import { describe, expect, it } from "vitest";
import {
  egressCaSecretName,
  FAL_SECRET,
  imageProviderSecretName,
  isEgressCaSecret,
  llmProviderSecretName,
  OPENROUTER_SECRET,
  TAVILY_SECRET,
} from "./names.js";

describe("provider secret names", () => {
  it.each(["fal", "tavily", "openrouter", "openai"])(
    "keeps an LLM and an image provider named %s apart from each other and the fixed rows",
    (name) => {
      const rows = [
        llmProviderSecretName(name),
        imageProviderSecretName({ name, type: "openai_compatible" }),
        FAL_SECRET,
        OPENROUTER_SECRET,
        TAVILY_SECRET,
      ];
      expect(new Set(rows).size).toBe(rows.length);
    },
  );

  it("gives only the built-in fal provider the row its seed reads", () => {
    expect(imageProviderSecretName({ name: "fal", type: "fal" })).toBe(FAL_SECRET);
    expect(imageProviderSecretName({ name: "fal-two", type: "fal" })).toBe(
      "image_provider:fal-two",
    );
  });
});

describe("the egress ca's secret names", () => {
  it("are told apart from every other secret's", () => {
    expect(isEgressCaSecret(egressCaSecretName(1))).toBe(true);
    expect(isEgressCaSecret(egressCaSecretName(12))).toBe(true);
    expect(isEgressCaSecret("weather_key")).toBe(false);
    expect(isEgressCaSecret("egress-ca/weather")).toBe(false);
  });
});
