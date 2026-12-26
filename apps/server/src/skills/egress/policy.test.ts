import { describe, expect, it } from "vitest";
import { portOf } from "../http-destination.js";
import {
  decideEgress,
  destinationOfAuthority,
  type EgressAdmission,
  type EgressRequest,
} from "./policy.js";
import { secretPlaceholder } from "./secret-placement.js";

const subject = { class: "run", runId: "0190a5f0-0000-7000-8000-000000000001" } as const;
const admitted: Extract<EgressAdmission, { kind: "admitted" }> = {
  kind: "admitted",
  subject,
  shadow: false,
  limits: "container_run",
  bound: [],
  allow: ["api.test", "*.zone.test", "xn--bcher-kva.test", "ported.test:8443"],
};
const CAP = 100;
const PLACEHOLDER = secretPlaceholder(new Uint8Array(32), subject.runId, "key");

function request(over: Partial<EgressRequest> = {}): EgressRequest {
  const url = over.url ?? "https://api.test/a";
  const parsed = new URL(url, "https://api.test");
  return {
    method: "GET",
    url,
    destination: { host: parsed.hostname, port: portOf(parsed) },
    headers: [["Host", parsed.host]],
    body: new Uint8Array(),
    ...over,
  };
}

const decide = (over: Partial<EgressRequest> = {}, admission: EgressAdmission = admitted) =>
  decideEgress(request(over), admission, CAP, () => PLACEHOLDER);

describe("decideEgress", () => {
  it("forwards to an allowed host, and records no query", () => {
    expect(decide({ url: "https://ported.test:8443/a/b?token=x#frag" })).toEqual({
      kind: "forward",
      subject,
      target: { method: "GET", origin: "https://ported.test:8443", path: "/a/b" },
      limits: "container_run",
      sites: [],
      misused: [],
      url: "https://ported.test:8443/a/b?token=x",
    });
  });

  it("drops userinfo, and records none of it", () => {
    const decision = decide({ url: "https://user:pass@api.test/" });

    expect(decision).toMatchObject({ kind: "forward", url: "https://api.test/" });
    expect(JSON.stringify(decision)).not.toContain("pass");
  });

  it("reads one host under every spelling", () => {
    expect(
      decide({
        url: "https://API.test./",
        destination: { host: "api.TEST.", port: 443 },
        headers: [["host", "Api.test:443"]],
      }),
    ).toMatchObject({ kind: "forward", url: "https://api.test/" });
    expect(decide({ url: "https://bücher.test/" })).toMatchObject({
      kind: "forward",
    });
  });

  it.each([
    ["a host off the allowlist", { url: "https://other.test/" }],
    ["a wildcard's apex", { url: "https://zone.test/" }],
    ["a tunnel to another destination", { destination: { host: "10.0.0.1", port: 443 } }],
    ["a port no entry names", { url: "https://api.test:8443/" }],
    ["a port no entry names, over http", { url: "http://a.zone.test:22/" }],
    ["443 on an entry with another port", { url: "https://ported.test/" }],
    ["a tunnel to another port", { destination: { host: "api.test", port: 22 } }],
    [
      "an allowed url in a tunnel to a refused port",
      { url: "https://ported.test:8443/", destination: { host: "ported.test", port: 443 } },
    ],
    ["a Host with another port", { headers: [["Host", "api.test:80"]] as const }],
    [
      "a Host without the url's port",
      { url: "https://ported.test:8443/", headers: [["Host", "ported.test"]] as const },
    ],
    ["a Host that names another", { headers: [["Host", "other.test"]] as const }],
    ["a Host that names nothing", { headers: [["Host", "a b"]] as const }],
    [
      "two Hosts",
      {
        headers: [
          ["Host", "api.test"],
          ["host", "api.test"],
        ] as const,
      },
    ],
  ])("denies %s", (_name, over) => {
    expect(decide(over)).toMatchObject({ kind: "refuse", reason: "host_not_allowed" });
  });

  it.each([
    ["https on 80", "https://api.test:80/"],
    ["http on 443", "http://api.test:443/"],
    ["http on its default port", "http://a.zone.test/"],
  ])("forwards %s to a host listed without a port", (_name, url) => {
    expect(decide({ url })).toMatchObject({ kind: "forward", url });
  });

  it.each(["ftp://api.test/", "/relative", "ws://api.test/"])("refuses %s", (url) => {
    expect(decide({ url })).toMatchObject({
      kind: "refuse",
      reason: "not_http",
    });
  });

  it.each([
    ["a declared length over the cap", [["Content-Length", "101"]] as const, 50],
    ["a declared body the wire layer dropped", [["Content-Length", "50"]] as const, 0],
    ["a chunked body it dropped", [["Transfer-Encoding", "chunked"]] as const, 0],
  ])("refuses %s", (_name, headers, heldBodyBytes) => {
    expect(decide({ headers, body: new Uint8Array(heldBodyBytes) })).toMatchObject({
      kind: "refuse",
      reason: "too_large",
    });
  });

  it.each([
    ["at the cap", [["Content-Length", "100"]] as const, 100],
    ["empty", [["Content-Length", "0"]] as const, 0],
    ["chunked", [["Transfer-Encoding", "chunked"]] as const, 7],
  ])("forwards a body %s", (_name, headers, heldBodyBytes) => {
    expect(decide({ headers, body: new Uint8Array(heldBodyBytes) }).kind).toBe("forward");
  });

  it.each([
    ["a write", { method: "POST" }, "shadow"],
    ["a GET that writes", { url: "https://api.telegram.org/bot1/sendMessage" }, "shadow"],
    ["a read", {}, "forward"],
    ["a write off the allowlist", { method: "POST", url: "https://other.test/" }, "refuse"],
  ])("answers a shadow run's request: %s", (_name, over, kind) => {
    const allow = ["api.test", "api.telegram.org"];

    expect(decide(over, { ...admitted, shadow: true, allow }).kind).toBe(kind);
  });

  it.each([
    ["a read of an allowed host", {}, { kind: "shadow" }],
    ["a write to one", { method: "POST" }, { kind: "shadow" }],
    ["another host", { url: "https://other.test/" }, { reason: "host_not_allowed" }],
    [
      "another Host",
      { headers: [["Host", "other.test"]] as const },
      { reason: "host_not_allowed" },
    ],
    [
      "a body over the cap",
      { headers: [["Content-Length", "101"]] as const },
      { reason: "too_large" },
    ],
  ])("sends nothing for a subject that is only shadowed: %s", (_name, over, decision) => {
    const register = { class: "verify_code", registerSessionId: subject.runId } as const;

    expect(
      decide(over, { kind: "shadow_only", subject: register, allow: admitted.allow }),
    ).toMatchObject({ subject: register, ...decision });
  });

  describe("a bound secret", () => {
    const bound = {
      ...admitted,
      bound: [
        {
          name: "key",
          binding: { destination: "https://api.test/*", location: "path", path: "/{{value}}/*" },
        },
      ],
    } as const;

    it("is found in its place, and is not in the path recorded", () => {
      expect(decide({ url: `https://api.test/${PLACEHOLDER}/a` }, bound)).toMatchObject({
        kind: "forward",
        url: `https://api.test/${PLACEHOLDER}/a`,
        target: { path: "/{{value}}/a" },
        sites: [{ name: "key", at: { kind: "path", index: 0 } }],
        misused: [],
      });
    });

    it("is reported misused, whatever becomes of the request", () => {
      const misused = ["key"];
      const url = `https://api.test/a?q=${PLACEHOLDER}`;

      expect(decide({ url }, bound)).toMatchObject({ kind: "forward", sites: [], misused });
      const bindings = [{ name: "key", use: "misuse" }];
      expect(decide({ url: `https://other.test/${PLACEHOLDER}` }, bound)).toMatchObject({
        kind: "refuse",
        reason: "host_not_allowed",
        bindings,
      });
      expect(decide({ url, method: "POST" }, { ...bound, shadow: true })).toMatchObject({
        kind: "shadow",
        bindings,
      });
    });

    it.each([
      ["/{{value}}/*", "sendMessage", "shadow"],
      ["/{{value}}/*", "getMe", "forward"],
      ["/bot{{value}}/*", "getMe", "forward"],
      // One segment as sent, two as the server reads it.
      ["/bot1%2F{{value}}", null, "shadow"],
    ] as const)("%s makes a shadow run's GET of %s a %s", (path, method, kind) => {
      const destination = "https://api.telegram.org/*";
      const telegram = {
        ...admitted,
        allow: ["api.telegram.org"],
        shadow: true,
        bound: [{ name: "key", binding: { destination, location: "path" as const, path } }],
      };
      const sent = path.replace("{{value}}", PLACEHOLDER).replace("*", method ?? "");

      expect(decide({ url: `https://api.telegram.org${sent}` }, telegram)).toMatchObject({ kind });
    });

    it("is reported withheld from a request that isn't sent, though in its place", () => {
      const url = `https://api.test/${PLACEHOLDER}/a`;
      const bindings = [{ name: "key", use: "withheld" }];

      expect(decide({ url }, { ...bound, allow: ["zone.test"] })).toMatchObject({
        kind: "refuse",
        reason: "host_not_allowed",
        bindings,
      });
      expect(decide({ url, method: "POST" }, { ...bound, shadow: true })).toMatchObject({
        kind: "shadow",
        bindings,
      });
    });
  });

  it("records a refused run's placeholder as its template's text", () => {
    const url = `https://api.test/${PLACEHOLDER}/a`;

    expect(decide({ url }, { kind: "revoked", subject })).toMatchObject({
      target: { path: "/{{value}}/a" },
    });
  });

  it("refuses a revoked subject by name, and a missing one without", () => {
    expect(decide({}, { kind: "revoked", subject })).toMatchObject({
      kind: "refuse",
      reason: "credential_revoked",
      subject,
    });
    expect(decide({}, { kind: "missing" })).toEqual({
      kind: "refuse",
      reason: "credential_missing",
    });
  });
});

describe("destinationOfAuthority", () => {
  it.each([
    ["Api.Test.:8443", { host: "api.test", port: 8443 }],
    ["[::1]:443", { host: "::1", port: 443 }],
    ["api.test", { host: "api.test", port: 80 }],
    ["api.test:0", null],
    ["api.test:65536", null],
    ["api.test:", null],
    ["user@api.test", null],
    ["api.test/x", null],
    ["", null],
  ])("reads %j as %j", (authority, destination) => {
    expect(destinationOfAuthority(authority, 80)).toEqual(destination);
  });
});
