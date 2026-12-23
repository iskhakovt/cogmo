import { describe, expect, it } from "vitest";
import {
  credentialOfAuthorization,
  credentialOfTags,
  egressMask,
  mintEgressCredential,
  proxyAuthorization,
  proxyUrl,
  verifyEgressCredential,
} from "./credential.js";

const KEY = new Uint8Array(32).fill(1);
const RUN = "0190a5f0-0000-7000-8000-000000000001";
const OTHER = "0190a5f0-0000-7000-8000-000000000002";
const minted = mintEgressCredential(KEY, { class: "run", runId: RUN });
const mac = minted.slice(minted.lastIndexOf(".") + 1);

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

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

  describe("of a register's session", () => {
    const install = mintEgressCredential(KEY, { class: "verify_install", registerSessionId: RUN });
    const installMac = install.slice(install.lastIndexOf(".") + 1);

    it.each([
      ["verify_install", "register_install"],
      ["verify_code", "register_code"],
    ] as const)("spells out %s's subject and its phase", (egressClass, phase) => {
      const subject = { class: egressClass, registerSessionId: RUN };
      const credential = mintEgressCredential(KEY, subject);

      expect(credential.slice(0, credential.lastIndexOf("."))).toBe(
        `${egressClass}.register.${RUN}.${phase}`,
      );
      expect(verifyEgressCredential(KEY, credential)._unsafeUnwrap()).toEqual(subject);
    });

    it.each([
      ["the other class", `verify_code.register.${RUN}.register_code.${installMac}`],
      ["another session", `verify_install.register.${OTHER}.register_install.${installMac}`],
      ["the other class's phase", `verify_install.register.${RUN}.register_code.${installMac}`],
      ["another kind of subject", `verify_install.draft.${RUN}.register_install.${installMac}`],
      ["no phase", `verify_install.register.${RUN}.${installMac}`],
      ["a run's form", `verify_install.${RUN}.${installMac}`],
    ])("refuses %s under its mac", (_name, credential) => {
      expect(verifyEgressCredential(KEY, credential).isErr()).toBe(true);
    });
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

const mask = egressMask(minted);

describe("egressMask, on text", () => {
  it.each([
    ["the credential", minted],
    ["a proxy URL's password", new URL(proxyUrl(minted, 3128)).password],
    ["an authorization's payload", proxyAuthorization(minted).slice("Basic ".length)],
  ])("masks %s wherever it is", (_name, form) => {
    expect(mask.text(`a ${form}, "${form}"`)).toBe('a [egress credential], "[egress credential]"');
  });

  it.each(["verify_install", "verify_code"] as const)("masks a register's, of %s", (own) => {
    const credential = mintEgressCredential(KEY, { class: own, registerSessionId: RUN });
    const url = proxyUrl(credential, 3128);

    expect(egressMask(credential).text(`${credential} ${url}`)).toBe(
      "[egress credential] http://metadata:[egress credential]@127.0.0.1:3128",
    );
  });

  const formsOf = (credential: string) => [
    credential,
    new URL(proxyUrl(credential, 3128)).password,
    proxyAuthorization(credential).slice("Basic ".length),
  ];
  const forms = formsOf(minted);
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
      expect(mask.text(`/v1/${encode(form)}/x`)).toBe("/v1/[egress credential]/x");
    }
  });

  it.each([
    ["base64url JSON", Buffer.from('{"tags":["news","sport"]}').toString("base64url")],
    ["a tag that begins like a class", Buffer.from('{"tags":["runner"]}').toString("base64url")],
    ["a tag that begins as one", Buffer.from('{"tags":["run.report"]}').toString("base64url")],
    [
      "a tag as long as one",
      Buffer.from(`{"tags":["run.report.${"a".repeat(73)}"]}`).toString("base64url"),
    ],
    ["another run's", mintEgressCredential(KEY, { class: "run", runId: OTHER })],
    ["a user called metadata", Buffer.from("metadata:a-password").toString("base64")],
  ])("leaves %s, and masks the one behind it", (_name, text) => {
    expect(mask.text(`${text}-${minted}`)).toBe(`${text}-[egress credential]`);
  });

  it.each([
    ["two hex digits", "ab"],
    ["one", "5"],
    ["the pairs of a character encoded many times over", "25".repeat(100_000)],
  ])("leaves %s that begin a text before a whole one", (_name, before) => {
    for (const form of [...forms, ...forms.map(everyCharacter)]) {
      expect(mask.text(`${before}${form}!`)).toBe(`${before}[egress credential]!`);
    }
  });

  it("masks two in a row, and leaves what follows one", () => {
    for (const form of forms) {
      expect(mask.text(`${form}-${form}-key.x`)).toBe(
        "[egress credential]-[egress credential]-key.x",
      );
    }
  });

  it.each([
    ["as it is", (text: string) => text],
    ["percent-encoded", everyCharacter],
    ["percent-encoded twice", (text: string) => encodeURIComponent(everyCharacter(text))],
    [
      "percent-encoded nine times",
      (text: string) => everyCharacter(text).replaceAll("%", `%${"25".repeat(8)}`),
    ],
  ])(
    "leaves no part of a form, %s, that holds its MAC when a text is cut inside it",
    { timeout: 30_000 },
    (_name, encode) => {
      for (const own of ["run", "populate", "verify_install", "verify_code"] as const) {
        const credential = mintEgressCredential(
          KEY,
          own === "run" || own === "populate"
            ? { class: own, runId: RUN }
            : { class: own, registerSessionId: RUN },
        );
        const hidden = egressMask(credential);
        const claim = credential.slice(0, credential.lastIndexOf(".") + 1);
        const others = Array.from(BASE64URL, (c) => formsOf(claim + c.repeat(mac.length)));
        for (const [index, plain] of formsOf(credential).entries()) {
          // How much of the form is the same whatever the MAC.
          const open = Array.from(plain).findIndex((c, at) =>
            others.some((other) => other[index]?.[at] !== c),
          );
          const form = encode(plain);
          const width = form.length / plain.length;
          // The widest encoding is 19 characters for each of the form's, so
          // steps of 5 still cut at every offset into one.
          for (let at = 1; at < form.length; at += width > 5 ? 5 : 1) {
            const start = form.slice(0, at);
            for (const mark of ["", "…"]) {
              const kept = hidden.text(`saw ${start}${mark}`);
              // From the first hex digit of the first character that depends on the MAC.
              if (at >= open * width + Math.max(1, width - 1))
                expect(kept).toMatch(/^saw \[egress credential\]/);
              // What comes before the MAC is no secret, and other text can end in it.
              if (at <= open * width) expect(kept).toBe(`saw ${start}${mark}`);
            }
            // Short of 16 characters of the form, and its padding, it is left.
            if (form.length - at >= 18 * width) {
              expect(hidden.text(`${form.slice(at)} seen`)).toBe("[egress credential] seen");
            }
          }
        }
      }
    },
  );

  it("leaves a run's claim that ends a text", () => {
    expect(mask.text(`wrote run.${RUN}`)).toBe(`wrote run.${RUN}`);
    expect(mask.text(`wrote run.${RUN}.…`)).toBe(`wrote run.${RUN}.…`);
  });

  it("leaves other text alone", () => {
    const text = `run.${RUN} metadata: {"tags":["run"]} ${Buffer.from("metal").toString("base64")}`;
    expect(mask.text(text)).toBe(text);
  });
});

describe("egressMask, on JSON", () => {
  it("masks every string and key, and keeps the rest as it was", () => {
    const value = { a: [`x ${minted}`, 1, null, true, { [minted]: "b" }], c: "\\r\n\u2028" };

    expect(mask.json(value)).toEqual({
      a: ["x [egress credential]", 1, null, true, { "[egress credential]": "b" }],
      c: "\\r\n\u2028",
    });
  });

  it("keeps a control character whose JSON escape ends as a credential begins", () => {
    const text = `\run.${RUN}.${mac}`;

    expect(mask.json({ text })).toEqual({ text });
  });

  it("masks at any depth, with keys in order and `__proto__` a key", () => {
    const deep = JSON.parse(`${"[".repeat(100_000)}"${minted}"${"]".repeat(100_000)}`);
    let inner = mask.json(deep);
    while (Array.isArray(inner)) inner = inner[0];
    expect(inner).toBe("[egress credential]");

    const text = `{"b":1,"__proto__":{"x":"y"},"a":2}`;
    expect(JSON.stringify(mask.json(JSON.parse(text)))).toBe(text);
  });

  it("keeps every entry whose key it masks to a name already there", () => {
    const value = {
      "[egress credential]": 0,
      [minted]: 1,
      "[egress credential] (2)": 3,
    };

    expect(mask.json(value)).toEqual({
      "[egress credential]": 0,
      "[egress credential] (2)": 1,
      "[egress credential] (2) (2)": 3,
    });
  });

  it("puts every entry back in its place, containers between them", () => {
    const value = [1, { a: [minted, [], {}], b: 2 }, "x", [[minted], 3], minted];
    const masked = "[egress credential]";

    expect(mask.json(value)).toEqual([
      1,
      { a: [masked, [], {}], b: 2 },
      "x",
      [[masked], 3],
      masked,
    ]);
  });
});
