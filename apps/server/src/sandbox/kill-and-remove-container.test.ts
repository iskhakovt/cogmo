import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeAbortSignalTimeout, hungDaemonCall } from "../test/hung-daemon-call.js";
import type { DockerContainer, DockerFacade } from "./docker-facade.js";
import { killAndRemoveContainer } from "./kill-and-remove-container.js";

function daemonError(statusCode: number | undefined): Error {
  const error = new Error(`daemon ${statusCode ?? "?"}`);
  return statusCode === undefined ? error : Object.assign(error, { statusCode });
}

function stubDocker(): {
  docker: DockerFacade;
  container: ReturnType<typeof mock<DockerContainer>>;
} {
  const container = mock<DockerContainer>();
  container.kill.mockResolvedValue(undefined);
  container.remove.mockResolvedValue(undefined);
  const docker = mock<DockerFacade>();
  docker.getContainer.mockReturnValue(container);
  return { docker, container };
}

describe("killAndRemoveContainer", () => {
  it("kills with SIGTERM, then force-removes with the container's anonymous volumes", async () => {
    const { docker, container } = stubDocker();
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result.isOk()).toBe(true);
    expect(container.kill).toHaveBeenCalledWith({
      signal: "SIGTERM",
      abortSignal: expect.any(AbortSignal),
    });
    expect(container.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
  });

  it.each([304, 409, 404])("tolerates a %i on kill and still removes", async (code) => {
    const { docker, container } = stubDocker();
    container.kill.mockRejectedValue(daemonError(code));
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result.isOk()).toBe(true);
    expect(container.remove).toHaveBeenCalledTimes(1);
  });

  it("answers gone once the daemon has removed the container", async () => {
    const { docker } = stubDocker();
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
  });

  it.each([
    [404, "gone"],
    [409, "removal_in_progress"],
  ] as const)("tolerates a %i on remove as %s", async (code, kind) => {
    const { docker, container } = stubDocker();
    container.remove.mockRejectedValue(daemonError(code));
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result._unsafeUnwrap()).toEqual({ kind });
  });

  it("returns a kill daemon_error for any other kill status and does not remove", async () => {
    const { docker, container } = stubDocker();
    const error = daemonError(500);
    container.kill.mockRejectedValue(error);
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result.isErr() && result.error).toEqual({
      kind: "daemon_error",
      op: "kill",
      statusCode: 500,
      error,
    });
    expect(container.remove).not.toHaveBeenCalled();
  });

  it("returns a remove daemon_error for any other remove status", async () => {
    const { docker, container } = stubDocker();
    const error = daemonError(500);
    container.remove.mockRejectedValue(error);
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result.isErr() && result.error).toMatchObject({ op: "remove", statusCode: 500 });
  });

  it("reports an undefined statusCode for an error without one", async () => {
    const { docker, container } = stubDocker();
    container.kill.mockRejectedValue(daemonError(undefined));
    const result = await killAndRemoveContainer(docker, "c1");
    expect(result.isErr() && result.error).toMatchObject({ op: "kill", statusCode: undefined });
  });

  describe("a call the daemon never answers", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it.each(["kill", "remove"] as const)(
      "cuts the %s off after 30 seconds as a daemon_error with no status",
      async (op) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        fakeAbortSignalTimeout();
        const { docker, container } = stubDocker();
        const hung = hungDaemonCall();
        container[op].mockImplementation(hung.call);

        let settled = false;
        const removing = killAndRemoveContainer(docker, "c1").finally(() => {
          settled = true;
        });
        await hung.reached;
        await vi.advanceTimersByTimeAsync(29_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect((await removing)._unsafeUnwrapErr()).toMatchObject({
          kind: "daemon_error",
          op,
          statusCode: undefined,
        });
        expect(container.remove).toHaveBeenCalledTimes(op === "kill" ? 0 : 1);
      },
    );
  });
});
