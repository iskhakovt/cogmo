import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boundSecrets, PlacedBindingSchema, SkillSecretSchema } from "./secret-binding.js";

const destination = "https://api.test/*";

describe("SkillSecretSchema", () => {
  const accepts = (binding: unknown) => SkillSecretSchema.safeParse({ name: "s", binding }).success;

  it.each([
    { destination, location: "header", header: "Authorization: Bearer {{value}}" },
    { destination, location: "header", header: "X-Key:{{value}}" },
    { destination: "https://api.test:8443", location: "query", query: "api_key" },
    { destination, location: "path", path: "/bot{{value}}/*" },
    { destination, location: "path", path: "/{{value}}" },
    { destination, location: "path", path: "/id%3A{{value}}%2f" },
    { destination: "https://api.test:65535", location: "query", query: "k" },
    { destination: `https://api.test/${"a".repeat(183)}`, location: "query", query: "k" },
  ])("takes a binding that names its place: %o", (binding) => {
    expect(accepts(binding)).toBe(true);
  });

  it.each([
    ["plain http", { destination: "http://api.test/*", location: "query", query: "k" }],
    [
      "a port past the last",
      { destination: "https://api.test:65536", location: "query", query: "k" },
    ],
    ["any host", { destination: "https://*.test/*", location: "query", query: "k" }],
    ["userinfo", { destination: "https://a@api.test/*", location: "query", query: "k" }],
    ["part of a segment", { destination: "https://api.test/a*", location: "query", query: "k" }],
    [
      "a path a URL would encode",
      { destination: "https://api.test/é", location: "query", query: "k" },
    ],
    ["a dot segment", { destination: "https://api.test/a/%2E/*", location: "query", query: "k" }],
    ["a dot segment in a template", { destination, location: "path", path: "/../{{value}}" }],
    [
      "a destination past 200 characters",
      { destination: `https://api.test/${"a".repeat(184)}`, location: "query", query: "k" },
    ],
    ["a query", { destination: "https://api.test/a?b", location: "query", query: "k" }],
    ["a header without the slot", { destination, location: "header", header: "X-Key: k" }],
    ["two slots", { destination, location: "header", header: "X: {{value}}{{value}}" }],
    ["a line break", { destination, location: "header", header: "X: {{value}}\nY: a" }],
    ["the Host header", { destination, location: "header", header: "Host: {{value}}" }],
    ["a framing header", { destination, location: "header", header: "content-length: {{value}}" }],
    ["half an escape before the slot", { destination, location: "path", path: "/id%4{{value}}" }],
    ["two path slots", { destination, location: "path", path: "/{{value}}/{{value}}" }],
    ["another place's field", { destination, location: "query", query: "k", path: "/{{value}}" }],
    ["a place without its location", { destination, header: "X-Key: {{value}}" }],
    ["an unknown place", { destination, location: "body" }],
    ["an exchange, which is not built", { destination, exchange: "oauth_refresh" }],
    ["a place and a legacy one", { destination, location: "query", query: "k", substitute: "url" }],
  ])("refuses %s", (_name, binding) => {
    expect(accepts(binding)).toBe(false);
  });

  // An author checks the manifest against this schema, which holds no `.refine()`.
  it.each([
    ["destination", "https://api.test:65535/a", true],
    ["destination", "https://api.test:65536/a", false],
    ["destination", "https://api.test/a/..", false],
    ["destination", "https://api.test/%2e%2E/a", false],
    ["destination", "https://api.test/..a/...", true],
    ["path", "/./{{value}}", false],
    ["path", "/..{{value}}", true],
    ["header", "hOST: {{value}}", false],
    ["header", "Transfer-Encoding: {{value}}", false],
    ["header", "Host-Key: {{value}}", true],
  ])("gives the JSON Schema a pattern for a %s like %s: %s", (field, text, taken) => {
    const patterns = PlacedBindingSchema.options.flatMap((place) => {
      const property = z.toJSONSchema(place).properties?.[field];
      return typeof property === "object" && property.pattern !== undefined
        ? [new RegExp(property.pattern)]
        : [];
    });

    expect(patterns).not.toEqual([]);
    expect(patterns.map((pattern) => pattern.test(text))).toEqual(patterns.map(() => taken));
  });
});

describe("boundSecrets", () => {
  it("enforces the bindings that name a place, a header: template among them", () => {
    const placed = { destination, location: "query", query: "k" } as const;

    expect(
      boundSecrets([
        "raw",
        { name: "unbound" },
        { name: "unplaced", binding: { destination } },
        { name: "url", binding: { destination, substitute: "url" } },
        { name: "placed", binding: placed },
        { name: "legacy", binding: { destination, substitute: "header:X-Key: {{value}}" } },
      ]),
    ).toEqual([
      { name: "placed", binding: placed },
      { name: "legacy", binding: { destination, location: "header", header: "X-Key: {{value}}" } },
    ]);
  });

  it.each([
    ["a template without the slot", destination, "header:Authorization"],
    ["a destination no binding takes", "api.test", "header:X-Key: {{value}}"],
  ])("leaves a legacy binding raw with %s", (_name, to, substitute) => {
    const binding = { destination: to, substitute: substitute as `header:${string}` };

    expect(boundSecrets([{ name: "s", binding }])).toEqual([]);
  });
});
