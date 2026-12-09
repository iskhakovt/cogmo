import type Docker from "dockerode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { imagePresent, removeIgnoringNotFound, resolveContainerHost } from "./container-host.js";

function dockerError(statusCode: number): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode})`), { statusCode });
}

function dockerWithImage(inspect: () => Promise<Docker.ImageInspectInfo>): Docker {
  const image = mock<Docker.Image>();
  image.inspect.mockImplementation(inspect);
  const docker = mock<Docker>();
  docker.getImage.mockReturnValue(image);
  return docker;
}

describe("imagePresent", () => {
  it("is true when inspect answers", async () => {
    expect(
      await imagePresent(
        dockerWithImage(async () => mock<Docker.ImageInspectInfo>()),
        "img",
      ),
    ).toBe(true);
  });

  it("is false on a 404", async () => {
    const docker = dockerWithImage(() => Promise.reject(dockerError(404)));
    expect(await imagePresent(docker, "img")).toBe(false);
  });

  it("throws any other daemon error instead of reading it as a missing image", async () => {
    const denied = dockerError(403);
    const docker = dockerWithImage(() => Promise.reject(denied));
    await expect(imagePresent(docker, "img")).rejects.toBe(denied);
  });
});

describe("removeIgnoringNotFound", () => {
  it("resolves when the thing is already gone", async () => {
    await expect(
      removeIgnoringNotFound(() => Promise.reject(dockerError(404))),
    ).resolves.toBeUndefined();
  });

  it("rejects with any other failure", async () => {
    const inUse = dockerError(409);
    await expect(removeIgnoringNotFound(() => Promise.reject(inUse))).rejects.toBe(inUse);
  });
});

describe("resolveContainerHost", () => {
  afterEach(() => vi.unstubAllEnvs());

  function dockerWith(securityOptions: string[] | null, gateway: string): Docker {
    const network = mock<Docker.Network>();
    network.inspect.mockResolvedValue(
      mock<Docker.NetworkInspectInfo>({ IPAM: { Config: [{ Gateway: gateway }] } }),
    );
    const docker = mock<Docker>();
    docker.info.mockResolvedValue({ SecurityOptions: securityOptions });
    docker.getNetwork.mockReturnValue(network);
    return docker;
  }

  it("takes COGMO_TEST_HOST_ADDRESS when set", async () => {
    vi.stubEnv("COGMO_TEST_HOST_ADDRESS", "192.0.2.10");
    expect(await resolveContainerHost(dockerWith(["name=rootless"], "10.0.0.1"))).toEqual({
      rootless: true,
      hostAddress: "192.0.2.10",
    });
  });

  it("throws when it is set but empty", async () => {
    vi.stubEnv("COGMO_TEST_HOST_ADDRESS", "");
    await expect(resolveContainerHost(dockerWith(null, "172.17.0.1"))).rejects.toThrow(
      "COGMO_TEST_HOST_ADDRESS is set but empty",
    );
  });

  it("skips on a rootless daemon without it", async () => {
    vi.stubEnv("COGMO_TEST_HOST_ADDRESS", undefined);
    expect(await resolveContainerHost(dockerWith(["name=rootless"], "10.0.0.1"))).toHaveProperty(
      "skip",
    );
  });

  it("uses the bridge gateway on a rootful daemon", async () => {
    vi.stubEnv("COGMO_TEST_HOST_ADDRESS", undefined);
    expect(await resolveContainerHost(dockerWith(null, "172.17.0.1"))).toEqual({
      rootless: false,
      hostAddress: "172.17.0.1",
    });
  });
});
