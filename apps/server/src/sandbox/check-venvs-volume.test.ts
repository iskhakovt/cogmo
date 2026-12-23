import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { captureLogLines } from "../test/log-lines.js";
import { warnUnlabelledVenvsVolume } from "./check-venvs-volume.js";
import type { DockerFacade, DockerVolume, VolumeInspect } from "./docker-facade.js";

const VOLUME = "cogmo-skills-venvs";

/** A daemon whose volume inspects as `inspect` resolves or rejects. */
function daemon(inspect: () => Promise<VolumeInspect>) {
  const volume = mock<DockerVolume>();
  volume.inspect.mockImplementation(inspect);
  const docker = mock<DockerFacade>();
  docker.getVolume.mockReturnValue(volume);
  return docker;
}

const labelled = (labels: Record<string, string> | null) =>
  daemon(async () => ({ Name: VOLUME, Labels: labels }));

describe("warnUnlabelledVenvsVolume", () => {
  it.each([
    ["no labels", null],
    ["another's label", { "com.example": "x" }],
    ["the label with another value", { "cogmo.skills_venvs": "" }],
  ])("warns once of a volume with %s, naming it", async (_name, labels) => {
    const lines = captureLogLines("warn");
    const docker = labelled(labels);

    await warnUnlabelledVenvsVolume(docker, VOLUME);

    expect(docker.getVolume).toHaveBeenCalledWith(VOLUME);
    expect(lines()).toEqual([
      expect.objectContaining({
        volume: VOLUME,
        msg: expect.stringContaining("did not create for read-only mounts"),
      }),
    ]);
  });

  it("is silent about a volume Cogmo created, and about one still to create", async () => {
    const lines = captureLogLines("warn");

    await warnUnlabelledVenvsVolume(labelled({ "cogmo.skills_venvs": "read-only" }), VOLUME);
    await warnUnlabelledVenvsVolume(
      daemon(async () => {
        throw Object.assign(new Error("no such volume"), { statusCode: 404 });
      }),
      VOLUME,
    );

    expect(lines()).toEqual([]);
  });

  it("goes on when the daemon does not answer, saying the labels are unread", async () => {
    const lines = captureLogLines("warn");

    await warnUnlabelledVenvsVolume(
      daemon(async () => {
        throw Object.assign(new Error("daemon error"), { statusCode: 500 });
      }),
      VOLUME,
    );

    expect(lines()).toEqual([expect.objectContaining({ volume: VOLUME, statusCode: 500 })]);
  });
});
