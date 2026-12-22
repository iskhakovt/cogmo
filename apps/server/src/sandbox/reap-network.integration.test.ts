import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transactor } from "../db/index.js";
import { createTestDatabase } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import { LABEL_INSTANCE, LABEL_MANAGED } from "./labels.js";
import { reapNetwork } from "./reap-network.js";
import { DrizzleSandboxStore } from "./store/index.js";

let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSandboxStore;
let docker: Docker;

beforeAll(async () => {
  ({ tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
  docker = new Docker();
  await docker.ping();
});

afterAll(async () => {
  await close();
});

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

describe("reapNetwork (real Docker)", () => {
  async function networkRow(dockerId: string, instanceId: string): Promise<string> {
    const row = await tx((trx) =>
      store.insertNetwork(trx, {
        dockerId,
        parentId: null,
        rootTaskId: "019d0000-0000-7000-8000-00000000ae71",
        depth: 1,
        labels: {},
        ttlExpiresAt: new Date(),
        instanceId,
      }),
    );
    return row.id;
  }

  it("removes the network its row names by exact id, and leaves one named that id once it is gone", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "test-host", pid: 7 }));
    const labels = { [LABEL_MANAGED]: "true", [LABEL_INSTANCE]: inst.id };
    const deps = { docker, store, runInTx: tx };
    const created: string[] = [];
    try {
      const own = await docker.createNetwork({ Name: uniqueName("reap-own"), Labels: labels });
      created.push(own.id);
      const ownRow = await networkRow(own.id, inst.id);

      const reaped = await reapNetwork(deps, { id: ownRow, dockerId: own.id, reason: "cascade" });

      expect(reaped._unsafeUnwrap()).toEqual({ kind: "reaped" });
      await expect(docker.getNetwork(own.id).inspect()).rejects.toMatchObject({ statusCode: 404 });

      // A network gone out of band, and another named its id: the daemon
      // would resolve a remove by that id to the impostor by name.
      const gone = await docker.createNetwork({ Name: uniqueName("reap-gone"), Labels: labels });
      created.push(gone.id);
      const goneRow = await networkRow(gone.id, inst.id);
      await docker.getNetwork(gone.id).remove();
      const impostor = await docker.createNetwork({ Name: gone.id, Labels: labels });
      created.push(impostor.id);

      const result = await reapNetwork(deps, { id: goneRow, dockerId: gone.id, reason: "cascade" });

      expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
      expect((await docker.getNetwork(impostor.id).inspect()).Id).toBe(impostor.id);
      expect(await tx((trx) => store.getNetwork(trx, goneRow))).toMatchObject({
        status: "reaped",
        reapedReason: "gone",
      });
    } finally {
      for (const id of created) {
        await docker
          .getNetwork(id)
          .remove()
          .catch(() => {});
      }
    }
  }, 30_000);
});
