import { describe, expect, it } from "vitest";
import { checkRegistryHost } from "./registry-host.js";

describe("checkRegistryHost", () => {
  it.each([
    ["localhost", "localhost/x", "localhost"],
    ["localhost with a port", "localhost:5000/x", "localhost:5000"],
    ["uppercase localhost", "LOCALHOST/x", "LOCALHOST"],
    ["mixed-case localhost", "Localhost/x", "Localhost"],
    ["a *.localhost name", "registry.localhost/x", "registry.localhost"],
    ["a mixed-case *.localhost name", "Foo.LocalHost:5000/x", "Foo.LocalHost:5000"],
    ["localhost with a trailing dot", "localhost./x", "localhost."],
    ["a *.localhost name with a trailing dot", "a.localhost.:5000/x", "a.localhost.:5000"],
    ["a dotted-quad loopback", "127.0.0.1/x", "127.0.0.1"],
    ["a dotted quad with a port", "127.0.0.1:5000/x:3", "127.0.0.1:5000"],
    ["a public dotted quad", "8.8.8.8/x", "8.8.8.8"],
    ["a private dotted quad", "192.168.1.10:5000/x", "192.168.1.10:5000"],
    ["a dotted quad with a trailing dot", "10.0.0.1./x", "10.0.0.1."],
    ["two parts", "127.1/x", "127.1"],
    ["three parts", "10.0.1/x", "10.0.1"],
    ["one decimal number with a port", "2130706433:5000/x", "2130706433:5000"],
    ["one hex number with a port", "0x7f000001:5000/x", "0x7f000001:5000"],
    ["a hex first part", "0x7f.1/x", "0x7f.1"],
    ["an uppercase hex prefix", "0X7F.1/x", "0X7F.1"],
    ["octal parts", "0177.0.0.01/x", "0177.0.0.01"],
    ["a zero first part", "0.0.0.0/x", "0.0.0.0"],
    ["the largest two-part form", "1.16777215/x", "1.16777215"],
    ["a bracketed IPv6 loopback", "[::1]/x", "[::1]"],
    ["a bracketed IPv6 with a port", "[::1]:5000/x", "[::1]:5000"],
    ["a bracketed IPv6 with a zone", "[fe80::1%eth0]:5000/x", "[fe80::1%eth0]:5000"],
    ["an unbracketed IPv6", "::1/x", "::1"],
    ["a reference with a digest", `localhost:5000/x@sha256:${"0".repeat(64)}`, "localhost:5000"],
    ["a reference with a tag and digest", "127.1/a/b:3@sha256:abc", "127.1"],
    [
      "localhost.localdomain with a port",
      "localhost.localdomain:5000/x",
      "localhost.localdomain:5000",
    ],
    ["uppercase localhost.localdomain", "LOCALHOST.LocalDomain./x", "LOCALHOST.LocalDomain."],
    ["ip6-localhost with a port", "ip6-localhost:5000/x", "ip6-localhost:5000"],
    ["ip6-localhost with a trailing dot", "IP6-Localhost./x", "IP6-Localhost."],
    ["ip6-loopback with a port", "ip6-loopback:5000/x", "ip6-loopback:5000"],
    ["localhost4 with a port", "localhost4:5000/x", "localhost4:5000"],
    ["localhost6 with a port", "localhost6:5000/x", "localhost6:5000"],
    ["localhost4.localdomain4", "localhost4.localdomain4/x", "localhost4.localdomain4"],
    ["uppercase localhost6.localdomain6", "LOCALHOST6.localdomain6./x", "LOCALHOST6.localdomain6."],
    [
      "a *.localhost.localdomain name",
      "foo.localhost.localdomain:5000/x",
      "foo.localhost.localdomain:5000",
    ],
    ["localhost with two trailing dots", "localhost..:5000/x", "localhost..:5000"],
    ["a dotted quad with two trailing dots", "127.0.0.1../x", "127.0.0.1.."],
    ["a *.localhost name with two trailing dots", "a.localhost..:5000/x", "a.localhost..:5000"],
  ])("denies %s", (_label, reference, host) => {
    expect(checkRegistryHost(reference)._unsafeUnwrapErr()).toEqual({
      kind: "denied",
      message: `The registry host ${host} is not allowed by the Cogmo proxy`,
    });
  });

  it.each([
    ["a bare name", "alpine"],
    ["a name with a tag", "alpine:3"],
    ["a Docker Hub path", "library/alpine:3"],
    ["docker.io", "docker.io/library/alpine"],
    ["ghcr.io", "ghcr.io/x/y"],
    ["a registry with a port", "my-registry.example.com:5000/x"],
    ["bare localhost, a Docker Hub image", "localhost"],
    ["localhost with a tag, a Docker Hub image", "localhost:5000"],
    ["localhost as a later path component", "docker.io/localhost/x"],
    ["a name that starts with localhost", "localhostfoo.com/x"],
    ["a name that ends with localhost but not .localhost", "notlocalhost/x"],
    ["a .localhost suffix on another label", "localhost.example.com/x"],
    ["a dotted quad followed by labels", "1.2.3.4.example.com/x"],
    ["a hex-looking first label", "0x7f.example/x"],
    ["a single number, a Docker Hub namespace", "2130706433/x"],
    ["five numeric parts", "1.2.3.4.5/x"],
    ["a part over 255", "256.0.0.1/x"],
    ["a last part over its bytes", "1.2.3.256/x"],
    ["a two-part form over its bytes", "1.16777216/x"],
    ["a decimal over 32 bits", "4294967296:5000/x"],
    ["an octal part with 8", "08.0.0.1/x"],
    ["a bare hex prefix", "0x.1/x"],
    ["an empty part", "127..1/x"],
    ["a sign", "+1.2.3.4/x"],
    ["a .localdomain name other than localhost", "registry.localdomain/x"],
    ["a name that starts with localdomain", "localdomain.example.com/x"],
    ["ip6-localhost as a later label", "ip6-localhost.example.com/x"],
    ["localhost4 as a later label", "localhost4.example.com/x"],
    ["a bare alias, a Docker Hub namespace", "localhost4/x"],
    ["a .localdomain4 name other than localhost4", "registry.localdomain4/x"],
  ])("allows %s", (_label, reference) => {
    expect(checkRegistryHost(reference).isOk()).toBe(true);
  });

  it.each([
    ["a 255-character host", `${"a.".repeat(127)}a/x`],
    ["a 253-character host with a port", `${"a.".repeat(126)}a:5000/x`],
    ["a 255-character host with a five-digit port, 261 in all", `${"a.".repeat(127)}a:65535/x`],
    ["a dot run under the cap after a public host", `registry.example.com${".".repeat(200)}/x`],
  ])("allows %s, decided by the host rules", (_label, reference) => {
    expect(checkRegistryHost(reference).isOk()).toBe(true);
  });

  it("denies localhost behind a dot run under the cap", () => {
    expect(checkRegistryHost(`localhost${".".repeat(200)}:5000/x`)._unsafeUnwrapErr()).toEqual({
      kind: "denied",
      message: `The registry host localhost${".".repeat(200)}:5000 is not allowed by the Cogmo proxy`,
    });
  });

  it.each([
    ["a 256-character host", `${"a.".repeat(127)}ab/x`],
    ["a 256-character host with a port", `${"a.".repeat(127)}ab:5000/x`],
    ["a run of 50000 dots and a letter", `${".".repeat(50_000)}a/x`],
    ["a short host with a long tail after its colon", `localhost:${":".repeat(15_000)}/x`],
    ["a 255-character host with a six-digit port", `${"a.".repeat(127)}a:123456/x`],
  ])("denies %s by its length, without naming it", (_label, reference) => {
    expect(checkRegistryHost(reference)._unsafeUnwrapErr()).toEqual({
      kind: "denied",
      message:
        "A registry host over 255 characters, or 261 with its port, is not allowed by the Cogmo proxy",
    });
  });
});
