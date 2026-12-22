import { describe, expect, it } from "vitest";
import {
  decideEgress,
  type EgressAdmission,
  type EgressRequest,
  hostOfAuthority,
} from "./policy.js";

const subject = { class: "run", runId: "0190a5f0-0000-7000-8000-000000000001" } as const;
const admitted: EgressAdmission = {
  kind: "admitted",
  subject,
  shadow: false,
  allow: ["api.test", "*.zone.test", "xn--bcher-kva.test"],
};
const CAP = 100;

function request(over: Partial<EgressRequest> = {}): EgressRequest {
  const url = over.url ?? "https://api.test/a";
  const { hostname, host } = new URL(url, "https://api.test");
  return {
    method: "GET",
    url,
    destinationHost: hostname,
    headers: [["Host", host]],
    heldBodyBytes: 0,
    ...over,
  };
}

const decide = (over: Partial<EgressRequest> = {}, admission: EgressAdmission = admitted) =>
  decideEgress(request(over), admission, CAP);

describe("decideEgress", () => {
  it("forwards to an allowed host, and records no query", () => {
    expect(decide({ url: "https://api.test:8443/a/b?token=x#frag" })).toEqual({
      kind: "forward",
      subject,
      target: { method: "GET", origin: "https://api.test:8443", path: "/a/b" },
      url: "https://api.test:8443/a/b?token=x",
      host: "api.test",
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
        destinationHost: "api.TEST.",
        headers: [["host", "Api.test:443"]],
      }),
    ).toMatchObject({ kind: "forward", url: "https://api.test/", host: "api.test" });
    expect(decide({ url: "https://bücher.test/" })).toMatchObject({
      kind: "forward",
      host: "xn--bcher-kva.test",
    });
  });

  it.each([
    ["a host off the allowlist", { url: "https://other.test/" }],
    ["a wildcard's apex", { url: "https://zone.test/" }],
    ["a tunnel to another destination", { destinationHost: "10.0.0.1" }],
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
    expect(decide({ headers, heldBodyBytes })).toMatchObject({
      kind: "refuse",
      reason: "too_large",
    });
  });

  it.each([
    ["at the cap", [["Content-Length", "100"]] as const, 100],
    ["empty", [["Content-Length", "0"]] as const, 0],
    ["chunked", [["Transfer-Encoding", "chunked"]] as const, 7],
  ])("forwards a body %s", (_name, headers, heldBodyBytes) => {
    expect(decide({ headers, heldBodyBytes }).kind).toBe("forward");
  });

  it.each([
    ["a write", { method: "POST" }, "shadow"],
    ["a GET that writes", { url: "https://api.telegram.org/bot1/sendMessage" }, "shadow"],
    ["a read", {}, "forward"],
    ["a write off the allowlist", { method: "POST", url: "https://other.test/" }, "refuse"],
  ])("answers a shadow run's request: %s", (_name, over, kind) => {
    const allow = ["api.test", "api.telegram.org"];

    expect(decide(over, { kind: "admitted", subject, shadow: true, allow }).kind).toBe(kind);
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

describe("hostOfAuthority", () => {
  it.each([
    ["Api.Test.:443", "api.test"],
    ["[::1]:443", "::1"],
    ["api.test", "api.test"],
    ["user@api.test", null],
    ["api.test/x", null],
    ["", null],
  ])("reads %j as %j", (authority, host) => {
    expect(hostOfAuthority(authority)).toBe(host);
  });
});
