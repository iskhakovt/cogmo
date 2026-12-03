import { err } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { expectOk } from "../test/assertions.js";
import { assertRuntimeAvailable, dockerRuntimeName, rootlessFromInfo } from "./runtime.js";

function fakeDocker(runtimes: Record<string, unknown>) {
  return {
    info: vi.fn().mockResolvedValue({ Runtimes: runtimes }),
  } as any;
}

describe("dockerRuntimeName", () => {
  it("maps sysbox → sysbox-runc", () => {
    expect(dockerRuntimeName("sysbox")).toBe("sysbox-runc");
  });
  it("maps runc → runc", () => {
    expect(dockerRuntimeName("runc")).toBe("runc");
  });
});

describe("rootlessFromInfo", () => {
  it.each([
    { options: ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"], rootless: true },
    { options: ["name=seccomp,profile=builtin", "name=cgroupns"], rootless: false },
    { options: [], rootless: false },
    // Docker sends an empty list as null; a rootless daemon always lists name=rootless.
    { options: null, rootless: false },
  ])("reads $options as rootless: $rootless", ({ options, rootless }) => {
    expect(expectOk(rootlessFromInfo({ Runtimes: {}, SecurityOptions: options }))).toBe(rootless);
  });

  it.each([
    // A string would pass a substring match.
    { info: { SecurityOptions: "name=rootless" }, issue: /expected array, .* at SecurityOptions$/ },
    {
      info: { SecurityOptions: { name: "rootless" } },
      issue: /expected array, .* at SecurityOptions$/,
    },
    { info: { SecurityOptions: 1 }, issue: /expected array, .* at SecurityOptions$/ },
    {
      info: { SecurityOptions: ["name=rootless", 1] },
      issue: /expected string, .* at SecurityOptions\.1$/,
    },
    // Docker always sends the key.
    { info: { Runtimes: {} }, issue: /expected array, received undefined at SecurityOptions$/ },
    // dockerode's answer for a 200 whose body isn't JSON, or is JSON null.
    { info: Buffer.from("null"), issue: /expected array, received undefined at SecurityOptions$/ },
    { info: null, issue: /expected object, received null$/ },
    { info: ["name=rootless"], issue: /expected object, received array$/ },
  ])("reads $info as malformed", ({ info, issue }) => {
    expect(rootlessFromInfo(info)).toEqual(
      err({
        kind: "malformed",
        message: expect.stringMatching(
          new RegExp(`^unreadable SecurityOptions: .*${issue.source}`),
        ),
      }),
    );
  });
});

describe("assertRuntimeAvailable", () => {
  it("passes when the configured runtime is registered", async () => {
    const docker = fakeDocker({ runc: {}, "sysbox-runc": {} });
    await expect(assertRuntimeAvailable(docker, "sysbox")).resolves.toBeUndefined();
    await expect(assertRuntimeAvailable(docker, "runc")).resolves.toBeUndefined();
  });

  it("throws with a useful message when sysbox-runc is missing", async () => {
    const docker = fakeDocker({ runc: {} });
    await expect(assertRuntimeAvailable(docker, "sysbox")).rejects.toThrow(
      /SANDBOX_RUNTIME=sysbox.*sysbox-runc.*runc/s,
    );
  });

  it("throws when no runtimes at all are reported", async () => {
    const docker = fakeDocker({});
    await expect(assertRuntimeAvailable(docker, "runc")).rejects.toThrow(/<none>/);
  });

  it("propagates docker.info() failures", async () => {
    const docker = {
      info: vi.fn().mockRejectedValue(new Error("docker daemon unreachable")),
    } as any;
    await expect(assertRuntimeAvailable(docker, "runc")).rejects.toThrow(/unreachable/);
  });
});
