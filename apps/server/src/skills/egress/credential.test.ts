import { describe, expect, it } from "vitest";
import {
  credentialOfAuthorization,
  credentialOfTags,
  mintEgressCredential,
  proxyAuthorization,
  proxyUrl,
  redactEgressCredentials,
  redactEgressCredentialsIn,
  verifyEgressCredential,
} from "./credential.js";

const KEY = new Uint8Array(32).fill(1);
const RUN = "0190a5f0-0000-7000-8000-000000000001";
const OTHER = "0190a5f0-0000-7000-8000-000000000002";
const minted = mintEgressCredential(KEY, { class: "run", runId: RUN });
const mac = minted.slice(minted.lastIndexOf(".") + 1);

const basic = (text: string) => `Basic ${Buffer.from(text).toString("base64")}`;
const metadata = (value: unknown) =>
  basic(`metadata:${Buffer.from(JSON.stringify(value)).toString("base64url")}`);

describe("verifyEgressCredential", () => {
  it("names the subject it was minted for", () => {
    expect(verifyEgressCredential(KEY, minted)._unsafeUnwrap()).toEqual({
      class: "run",
      runId: RUN,
    });
  });

  it.each([
    ["another run", `run.${OTHER}.${mac}`],
    ["another class", `populate.${RUN}.${mac}`],
    ["a class there is not", `register.${RUN}.${mac}`],
    ["no mac", `run.${RUN}`],
    ["an empty mac", `run.${RUN}.`],
    ["a cut mac", `run.${RUN}.${mac.slice(0, -2)}`],
    ["a mac with characters its decoding skips", `run.${RUN}.${mac}!`],
    ["a further field", `${minted}.x`],
    ["no uuid", `run.x.${mac}`],
    ["nothing", ""],
  ])("refuses %s", (_name, credential) => {
    expect(verifyEgressCredential(KEY, credential).isErr()).toBe(true);
  });

  it("names a populate as one, with a credential of its own", () => {
    const populate = { class: "populate", runId: RUN } as const;
    const credential = mintEgressCredential(KEY, populate);

    expect(verifyEgressCredential(KEY, credential)._unsafeUnwrap()).toEqual(populate);
    expect(verifyEgressCredential(KEY, credential.replace("populate", "run")).isErr()).toBe(true);
  });

  it("refuses one minted under another key", () => {
    expect(verifyEgressCredential(new Uint8Array(32).fill(2), minted).isErr()).toBe(true);
  });
});

describe("credentialOfAuthorization", () => {
  it("reads back what proxyAuthorization writes", () => {
    expect(credentialOfAuthorization(proxyAuthorization(minted))).toBe(minted);
  });

  it.each([
    ["another scheme", `Bearer ${minted}`],
    ["another user", basic(`user:${minted}`)],
    ["no json", basic("metadata:nonsense")],
    ["no tag", metadata({ tags: [] })],
    ["two tags", metadata({ tags: [minted, minted] })],
    ["a further field", metadata({ tags: [minted], more: 1 })],
  ])("reads none from %s", (_name, value) => {
    expect(credentialOfAuthorization(value)).toBeNull();
  });
});

describe("credentialOfTags", () => {
  const tag = `socket-metadata:${minted}`;

  it.each([
    ["one", ["other", tag], minted],
    ["none", ["other"], null],
    ["two", [tag, tag], null],
  ])("with %s", (_name, tags, expected) => {
    expect(credentialOfTags(tags)).toBe(expected);
  });
});

describe("proxyUrl", () => {
  it("has a client send the credential as proxyAuthorization writes it", () => {
    const url = new URL(proxyUrl(minted, 3128));

    expect(url.origin).toBe("http://127.0.0.1:3128");
    expect(basic(`${url.username}:${url.password}`)).toBe(proxyAuthorization(minted));
  });
});

describe("redactEgressCredentials", () => {
  it.each([
    ["the credential", minted],
    ["an install's", mintEgressCredential(KEY, { class: "populate", runId: RUN })],
    ["a proxy URL's password", new URL(proxyUrl(minted, 3128)).password],
    ["an authorization's payload", proxyAuthorization(minted).slice("Basic ".length)],
  ])("masks %s wherever it is", (_name, form) => {
    expect(redactEgressCredentials(`a ${form}, "${form}"`)).toBe(
      'a [egress credential], "[egress credential]"',
    );
  });

  const forms = [
    minted,
    new URL(proxyUrl(minted, 3128)).password,
    proxyAuthorization(minted).slice("Basic ".length),
  ];
  const everyCharacter = (text: string) => text.replace(/./g, (c) => escaped(c));
  const escaped = (c: string) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`;

  it.each([
    ["its reserved characters", encodeURIComponent],
    ["its punctuation", (text: string) => text.replace(/[^a-z0-9]/gi, escaped)],
    ["every character", everyCharacter],
    ["every character, in capitals", (text: string) => everyCharacter(text).toUpperCase()],
    ["every character twice", (text: string) => encodeURIComponent(everyCharacter(text))],
    ["its first character", (text: string) => escaped(text.charAt(0)) + text.slice(1)],
  ])("masks each form with %s percent-encoded", (_name, encode) => {
    for (const form of forms) {
      expect(redactEgressCredentials(`/v1/${encode(form)}/x`)).toBe("/v1/[egress credential]/x");
    }
  });

  it.each([
    ["base64url JSON", Buffer.from('{"tags":["news","sport"]}').toString("base64url")],
    ["a tag that begins like a class", Buffer.from('{"tags":["runner"]}').toString("base64url")],
    ["a tag that begins as one", Buffer.from('{"tags":["run.report"]}').toString("base64url")],
    ["a user called metadata", Buffer.from("metadata:a-password").toString("base64")],
  ])("leaves %s that begins as an encoded credential does", (_name, text) => {
    expect(redactEgressCredentials(text)).toBe(text);
  });

  it("masks two in a row, and leaves what follows one", () => {
    for (const form of forms) {
      expect(redactEgressCredentials(`${form}-${form}-key.x`)).toBe(
        "[egress credential]-[egress credential]-key.x",
      );
    }
  });

  it("leaves other text alone", () => {
    const text = `run.${RUN} metadata: {"tags":["run"]} ${Buffer.from("metal").toString("base64")}`;
    expect(redactEgressCredentials(text)).toBe(text);
  });
});

describe("redactEgressCredentialsIn", () => {
  const other = mintEgressCredential(KEY, { class: "run", runId: OTHER });

  it("masks every string and key, and keeps the rest as it was", () => {
    const value = { a: [`x ${minted}`, 1, null, true, { [minted]: "b" }], c: "\\r\n\u2028" };

    expect(redactEgressCredentialsIn(value)).toEqual({
      a: ["x [egress credential]", 1, null, true, { "[egress credential]": "b" }],
      c: "\\r\n\u2028",
    });
  });

  it("keeps a control character whose JSON escape ends as a credential begins", () => {
    const text = `\run.${RUN}.${mac}`;

    expect(redactEgressCredentialsIn({ text })).toEqual({ text });
  });

  it("masks at any depth, with keys in order and `__proto__` a key", () => {
    const deep = JSON.parse(`${"[".repeat(100_000)}"${minted}"${"]".repeat(100_000)}`);
    let inner = redactEgressCredentialsIn(deep);
    while (Array.isArray(inner)) inner = inner[0];
    expect(inner).toBe("[egress credential]");

    const text = `{"b":1,"__proto__":{"x":"y"},"a":2}`;
    expect(JSON.stringify(redactEgressCredentialsIn(JSON.parse(text)))).toBe(text);
  });

  it("keeps every entry whose key it masks to a name already there", () => {
    const value = {
      "[egress credential]": 0,
      [minted]: 1,
      [other]: 2,
      "[egress credential] (2)": 3,
    };

    expect(redactEgressCredentialsIn(value)).toEqual({
      "[egress credential]": 0,
      "[egress credential] (2)": 1,
      "[egress credential] (3)": 2,
      "[egress credential] (2) (2)": 3,
    });
  });

  it("puts every entry back in its place, containers between them", () => {
    const value = [1, { a: [minted, [], {}], b: 2 }, "x", [[minted], 3], minted];
    const masked = "[egress credential]";

    expect(redactEgressCredentialsIn(value)).toEqual([
      1,
      { a: [masked, [], {}], b: 2 },
      "x",
      [[masked], 3],
      masked,
    ]);
  });
});
