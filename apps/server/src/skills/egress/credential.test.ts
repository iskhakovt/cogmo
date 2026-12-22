import { describe, expect, it } from "vitest";
import {
  credentialOfAuthorization,
  credentialOfTags,
  mintEgressCredential,
  proxyAuthorization,
  proxyUrl,
  redactEgressCredentials,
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

  it("leaves other text alone", () => {
    const text = `run.${RUN} metadata: {"tags":["run"]} ${Buffer.from("metal").toString("base64")}`;
    expect(redactEgressCredentials(text)).toBe(text);
  });
});
