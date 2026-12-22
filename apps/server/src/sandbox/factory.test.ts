import type Docker from "dockerode";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import { createSandboxBackend } from "./factory.js";
import type { SandboxClient } from "./index.js";
import type { CogmoSocketProxy } from "./proxy/index.js";
import type { SandboxStore } from "./store/index.js";
import { InMemoryVolumeNameLock } from "./volume-name-lock.js";

// The factory thinly wraps `LocalDockerSandboxClient.create`. We mock it at
// the module boundary and assert the deps are threaded through.
const localDockerCreate = vi.fn();

vi.mock("./supervisor.js", () => ({
  LocalDockerSandboxClient: {
    create: (...args: unknown[]) => localDockerCreate(...args),
  },
}));

beforeEach(() => {
  localDockerCreate.mockReset();
});

describe("createSandboxBackend", () => {
  describe("local-docker", () => {
    it("threads docker / store / runInTx / instanceId / proxy / askpassBaseDir / socketDir", async () => {
      localDockerCreate.mockResolvedValue(mock<SandboxClient>());
      // mock<T>() returns a typed Proxy that satisfies the deps interface
      // without casts. The factory dispatch test never invokes any of these
      // methods — it only asserts the values are threaded through unchanged.
      const docker = mock<Docker>();
      const store = mock<SandboxStore>();
      const runInTx: Transactor = vi.fn();
      const proxy = mock<CogmoSocketProxy>();
      const volumeNameLock = new InMemoryVolumeNameLock();
      await createSandboxBackend({
        docker,
        store,
        runInTx,
        instanceId: "inst-1",
        volumeNameLock,
        proxy,
        askpassBaseDir: "/var/lib/cogmo/askpass",
        socketDir: "/var/lib/cogmo/sockets",
      });
      expect(localDockerCreate).toHaveBeenCalledTimes(1);
      const callArg = localDockerCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(callArg).toMatchObject({
        docker,
        store,
        runInTx,
        instanceId: "inst-1",
        volumeNameLock,
        proxy,
        askpassBaseDir: "/var/lib/cogmo/askpass",
        socketDir: "/var/lib/cogmo/sockets",
      });
    });

    it("omits proxy, askpassBaseDir and socketDir from the call when not supplied", async () => {
      localDockerCreate.mockClear();
      localDockerCreate.mockResolvedValue(mock<SandboxClient>());
      const runInTx: Transactor = vi.fn();
      await createSandboxBackend({
        docker: mock<Docker>(),
        store: mock<SandboxStore>(),
        runInTx,
        instanceId: "inst-2",
        volumeNameLock: new InMemoryVolumeNameLock(),
      });
      const callArg = localDockerCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      // exactOptionalPropertyTypes: undefined is NOT the same as
      // missing — these keys must be absent.
      expect(callArg).not.toHaveProperty("proxy");
      expect(callArg).not.toHaveProperty("askpassBaseDir");
      expect(callArg).not.toHaveProperty("socketDir");
    });
  });
});
