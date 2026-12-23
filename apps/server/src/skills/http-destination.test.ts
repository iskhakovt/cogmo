import { describe, expect, it } from "vitest";
import {
  describeNotAllowed,
  destinationAllowed,
  hostListed,
  parseHttpUrl,
  portOf,
} from "./http-destination.js";

describe("parseHttpUrl", () => {
  it("parses an http or https URL as WHATWG does", () => {
    const parsed = parseHttpUrl("HTTPS://API.Example.com:8443/a/../b?q=1");
    expect(parsed._unsafeUnwrap().hostname).toBe("api.example.com");
    expect(parsed._unsafeUnwrap().pathname).toBe("/b");
  });

  it.each([
    ["no scheme", "api.example.com/x"],
    ["a port out of range", "https://api.example.com:99999/"],
    ["a space in the host", "https://exa mple.com/"],
  ])("refuses a URL with %s as unparseable", (_label, url) => {
    expect(parseHttpUrl(url)._unsafeUnwrapErr()).toEqual({ kind: "unparseable" });
  });

  it.each([
    ["file:///etc/passwd", "file:"],
    ["data:text/plain,hi", "data:"],
    ["ftp://api.example.com/", "ftp:"],
  ])("refuses %s as not http", (url, protocol) => {
    expect(parseHttpUrl(url)._unsafeUnwrapErr()).toEqual({ kind: "not_http", protocol });
  });
});

describe("destinationAllowed", () => {
  const LISTS = [["api.example.com"], ["*.example.com"], ["API.Example.COM"]];

  it.each([
    ["an exact entry", "api.example.com", ["api.example.com"], true],
    ["a wildcard one label deep", "api.example.com", ["*.example.com"], true],
    ["a wildcard at any depth", "a.b.example.com", ["*.example.com"], true],
    ["a wildcard's apex, not implied", "example.com", ["*.example.com"], false],
    ["a suffix that is not a label", "evilexample.com", ["*.example.com"], false],
    ["an entry in another case", "api.example.com", ["API.Example.COM"], true],
    ["a hostname in another case", "API.EXAMPLE.COM", ["api.example.com"], true],
    ["an empty list", "api.example.com", [], false],
  ])("matches %s", (_label, host, allow, expected) => {
    for (const bare of ["web", "any"] as const) {
      expect(destinationAllowed({ host, port: 443 }, allow, bare)).toBe(expected);
    }
    expect(hostListed(host, allow)).toBe(expected);
  });

  it.each([
    [80, true],
    [443, true],
    [22, false],
    [8443, false],
  ])(
    "admits port %i of a host listed without one: %s for the proxy, always directly",
    (port, web) => {
      for (const allow of LISTS) {
        const destination = { host: "api.example.com", port };
        expect(destinationAllowed(destination, allow, "web")).toBe(web);
        expect(destinationAllowed(destination, allow, "any")).toBe(true);
      }
    },
  );

  it.each([
    ["its port", "api.example.com", 8443, ["api.example.com:8443"], true],
    ["443", "api.example.com", 443, ["api.example.com:8443"], false],
    ["80", "api.example.com", 80, ["api.example.com:443"], false],
    ["another host on its port", "evil.org", 8443, ["api.example.com:8443"], false],
    ["its port under a wildcard", "a.b.example.com", 8443, ["*.example.com:8443"], true],
    ["443 under a wildcard", "a.b.example.com", 443, ["*.example.com:8443"], false],
    [
      "443 beside a bare entry",
      "api.example.com",
      443,
      ["api.example.com:8443", "api.example.com"],
      true,
    ],
  ])("judges, for an entry with a port, %s", (_label, host, port, allow, expected) => {
    for (const bare of ["web", "any"] as const) {
      expect(destinationAllowed({ host, port }, allow, bare)).toBe(expected);
    }
  });

  it("lists a host whose entry names a port", () => {
    expect(hostListed("api.example.com", ["*.example.com:8443"])).toBe(true);
  });
});

describe("portOf", () => {
  it.each([
    ["https://h.test/", 443],
    ["http://h.test/", 80],
    ["https://h.test:80/", 80],
    ["http://h.test:443/", 443],
    ["https://h.test:8443/", 8443],
  ])("reads %s as %i", (url, port) => {
    expect(portOf(new URL(url))).toBe(port);
  });
});

describe("describeNotAllowed", () => {
  it("says what would allow a port of a listed host", () => {
    expect(describeNotAllowed({ host: "h.test", port: 22 }, ["h.test:443"])).toBe(
      "port 22 of 'h.test' is not in this skill's network.allow list; an entry 'h.test:22' allows it",
    );
  });

  it("names a host that is not listed", () => {
    expect(describeNotAllowed({ host: "h.test", port: 22 }, ["other.test"])).toBe(
      "'h.test' is not in this skill's network.allow list",
    );
  });
});
