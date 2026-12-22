import { describe, expect, it, vi } from "vitest";
import { fencedDocker, type ReapDocker } from "./teardown-fence.js";

const EFFECTS: ReadonlyArray<[string, (docker: ReapDocker) => Promise<unknown>]> = [
  ["container.kill SIGTERM", (docker) => docker.getContainer("id").kill({ signal: "SIGTERM" })],
  ["container.remove true", (docker) => docker.getContainer("id").remove({ force: true })],
  ["network.remove", (docker) => docker.getNetwork("id").remove({})],
  ["volume.remove", (docker) => docker.getVolume("id").remove({})],
];

/** A daemon that logs each effect it runs. */
function daemon() {
  const ran: string[] = [];
  const facade: ReapDocker = {
    getContainer: () => ({
      kill: async (opts) => ran.push(`container.kill ${opts?.signal}`),
      remove: async (opts) => ran.push(`container.remove ${opts?.force}`),
    }),
    listNetworks: async () => [],
    getNetwork: () => ({ remove: async () => ran.push("network.remove") }),
    getVolume: () => ({
      inspect: async () => ({ Name: "id", Labels: null }),
      remove: async () => ran.push("volume.remove"),
    }),
  };
  return { facade, ran };
}

describe("fencedDocker", () => {
  it.each(EFFECTS)(
    "checks the fence before %s, and runs it with its options",
    async (name, run) => {
      const { facade, ran } = daemon();
      const check = vi.fn(async () => expect(ran).toEqual([]));

      await run(fencedDocker(facade, { check }));

      expect(check).toHaveBeenCalledTimes(1);
      expect(ran).toEqual([name]);
    },
  );

  it.each(EFFECTS)("runs no %s once the fence refuses", async (_name, run) => {
    const { facade, ran } = daemon();
    const lost = new Error("lost");

    await expect(run(fencedDocker(facade, { check: () => Promise.reject(lost) }))).rejects.toBe(
      lost,
    );

    expect(ran).toEqual([]);
  });

  it("reads without the fence", async () => {
    const check = vi.fn(async () => undefined);
    await fencedDocker(daemon().facade, { check }).getVolume("id").inspect();
    expect(check).not.toHaveBeenCalled();
  });
});
