import { err } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectOk } from "../test/assertions.js";
import type { DockerFacade } from "./docker-facade.js";
import { assertRuntimeAvailable, daemonFromInfo } from "./runtime.js";

function fakeDocker(runtimes: Record<string, unknown>): DockerFacade {
  const docker = mock<DockerFacade>();
  docker.info.mockResolvedValue({ Runtimes: runtimes });
  return docker;
}

describe("daemonFromInfo", () => {
  it.each([
    { options: ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"], rootless: true },
    { options: ["name=seccomp,profile=builtin", "name=cgroupns"], rootless: false },
    { options: [], rootless: false },
    // Docker sends an empty list as null; a rootless daemon always lists name=rootless.
    { options: null, rootless: false },
  ])("reads $options as rootless: $rootless", ({ options, rootless }) => {
    const info = { ID: "d-1", Runtimes: {}, SecurityOptions: options };
    expect(expectOk(daemonFromInfo(info))).toEqual({ rootless, id: "d-1" });
  });

  it.each([{}, { ID: "" }, { ID: 7 }])("reads no id from %o", (id) => {
    expect(expectOk(daemonFromInfo({ ...id, SecurityOptions: [] })).id).toBeNull();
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
    expect(daemonFromInfo(info)).toEqual(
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
  it("passes when runc is registered", async () => {
    await expect(assertRuntimeAvailable(fakeDocker({ runc: {} }))).resolves.toBeUndefined();
  });

  it("names the runtimes the daemon has when runc is missing, and only runc as the fix", async () => {
    const failure = await assertRuntimeAvailable(fakeDocker({ crun: {} })).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toMatch(/requires Docker runtime 'runc'.*knows: crun/s);
    expect(message).not.toMatch(/sysbox/i);
  });

  it("throws when no runtimes at all are reported", async () => {
    await expect(assertRuntimeAvailable(fakeDocker({}))).rejects.toThrow(/<none>/);
  });

  it("propagates docker.info() failures", async () => {
    const docker = mock<DockerFacade>();
    docker.info.mockRejectedValue(new Error("docker daemon unreachable"));
    await expect(assertRuntimeAvailable(docker)).rejects.toThrow(/unreachable/);
  });
});
