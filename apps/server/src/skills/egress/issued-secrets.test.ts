import { describe, expect, it } from "vitest";
import { IssuedSecrets } from "./issued-secrets.js";

function redact(path: string, ...values: string[]): string {
  const issued = new IssuedSecrets();
  issued.open("run");
  for (const value of values) issued.issue("run", value);
  return issued.redact("run", path);
}

/** The path a URL gives `value` written into it. */
const pathOf = (value: string) => new URL(`https://api.test/${value}`).pathname;

describe("IssuedSecrets", () => {
  it.each([
    ["as itself", "/bot12:ab/send", "/bot{{raw}}/send"],
    ["percent-encoded", "/bot12%3Aab/send", "/bot{{raw}}/send"],
    ["encoded in lower case and in part", "/%31%32%3aab", "/{{raw}}"],
    ["more than once", "/12:ab/12%3Aab", "/{{raw}}/{{raw}}"],
    ["not at all", "/12/ab", "/12/ab"],
  ])("redacts a value found %s", (_name, path, expected) => {
    expect(redact(path, "12:ab")).toBe(expected);
  });

  it("redacts a value beyond ascii, whichever way it is written", () => {
    expect(redact("/a/%C3%A9t%C3%A9/b", "été")).toBe("/a/{{raw}}/b");
    expect(redact("/a/été/b", "été")).toBe("/a/{{raw}}/b");
  });

  it.each(["abc%41xyz", "41xyz%", "a\\b", "a b", "%", "a%2Fb"])(
    "redacts %s, which reads like an escape or changes in a URL, written raw and encoded",
    (value) => {
      expect(redact(pathOf(value), value)).toBe("/{{raw}}");
      expect(redact(`/${encodeURIComponent(value)}`, value)).toBe("/{{raw}}");
    },
  );

  it.each([
    ["encoded in part", "abc%41%42xyz", "/abc%2541%42xyz", "/{{raw}}"],
    ["encoded twice", "12:ab", "/12%253Aab", "/{{raw}}"],
    ["whose last escape the path completes", "private key%", "/private%20key%41", "/{{raw}}41"],
    ["whose first digits an escape takes", "41 xyz", "/%41%20xyz", "/%{{raw}}"],
    ["encoded in part that an escape ends", "token%", "/%74oken%41", "/{{raw}}41"],
    ["encoded in part that an escape starts", "41secret", "/%41%73ecret", "/%{{raw}}"],
  ])("redacts a value %s", (_name, value, path, expected) => {
    expect(redact(path, value)).toBe(expected);
  });

  it.each([
    ["encodeURIComponent", encodeURIComponent],
    ["encodeURI", encodeURI],
    ["a form", (value: string) => new URLSearchParams({ v: value }).toString().slice(2)],
    ["encoding it twice", (value: string) => encodeURIComponent(encodeURIComponent(value))],
    [
      "a form, then encodeURIComponent",
      (value: string) => encodeURIComponent(new URLSearchParams({ v: value }).toString().slice(2)),
    ],
  ])("redacts a value written by %s", (_name, written) => {
    const value = "clé privée +&💧%41%";
    expect(redact(`/a/${written(value)}/b`, value)).toBe("/a/{{raw}}/b");
  });

  it("takes a value as long as a certificate bundle, and drops the path from where it starts", () => {
    const value = "MIIEpAIBAAKC".repeat(2_000);
    expect(redact("/health", value)).toBe("/health");
    expect(redact(`/${value}/x`, value)).toBe("/{{raw}}");
    expect(redact(`/a/${value.slice(0, 64)}`, value)).toBe("/a/{{raw}}");
    expect(redact(`/a/${value.slice(0, 60)}`, value)).toBe(`/a/${value.slice(0, 60)}`);
  });

  it("redacts a value that starts inside an escape of the path", () => {
    expect(redact("/%41xyz", "41xyz")).toBe("/%{{raw}}");
  });

  it("leaves nothing of a value that contains or overlaps another", () => {
    expect(redact("/abcdef", "abc", "abcdef")).toBe("/{{raw}}");
    expect(redact("/abcdef", "abcd", "cdef")).toBe("/{{raw}}");
    expect(redact("/ababa", "aba")).toBe("/{{raw}}");
  });

  it("keeps a path with a malformed escape", () => {
    expect(redact("/100%/12:ab", "12:ab")).toBe("/100%/{{raw}}");
  });

  it("takes time in proportion to the path, however often a value repeats", () => {
    const started = performance.now();

    expect(redact(`/${"k".repeat(60_000)}`, "k")).toBe("/{{raw}}");
    expect(redact(`/%${"25".repeat(30_000)}`, "%")).toBe("/{{raw}}");
    expect(redact(`/${"%25".repeat(20_000)}`, `${"%25".repeat(20)}x`)).not.toContain("{{raw}}");
    // As long as a request line may be.
    expect(redact(`/${"k".repeat(16_000)}`, "k".repeat(8_000))).toBe("/{{raw}}");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("gives no path for a run that is not open here, before it opens and once it closed", () => {
    const issued = new IssuedSecrets();
    expect(issued.redact("run", "/key")).toBe("");
    expect(() => issued.issue("run", "key")).toThrow("not open");

    issued.open("run");
    issued.issue("run", "");
    expect(issued.redact("run", "/key")).toBe("/key");
    issued.issue("run", "key");
    expect(issued.redact("run", "/key")).toBe("/{{raw}}");
    issued.close("run");
    expect(issued.redact("run", "/key")).toBe("");
  });
});
