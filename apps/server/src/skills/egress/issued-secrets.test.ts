import { describe, expect, it } from "vitest";
import { IssuedSecrets } from "./issued-secrets.js";

function redact(path: string, ...values: string[]): string {
  const issued = new IssuedSecrets();
  for (const value of values) issued.issue("run", value);
  return issued.redact("run", path);
}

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

  it("leaves nothing of a value that contains another", () => {
    expect(redact("/abcdef", "abc", "abcdef")).toBe("/{{raw}}");
  });

  it("keeps a path with a malformed escape", () => {
    expect(redact("/100%/12:ab", "12:ab")).toBe("/100%/{{raw}}");
  });

  it("redacts only the run's own values, until it is forgotten", () => {
    const issued = new IssuedSecrets();
    issued.issue("run", "key");
    issued.issue("run", "");

    expect(issued.redact("other", "/key")).toBe("/key");
    expect(issued.redact("run", "/key")).toBe("/{{raw}}");
    issued.forget("run");
    expect(issued.redact("run", "/key")).toBe("/key");
  });
});
