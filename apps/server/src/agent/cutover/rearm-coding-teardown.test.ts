import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { DockerContainer, DockerFacade, DockerVolume } from "../../sandbox/docker-facade.js";
import { LABEL_INSTANCE, LABEL_MANAGED, LABEL_ROOT_TASK } from "../../sandbox/labels.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import { containers, sandboxObjects } from "../../sandbox/store/schema.js";
import { LocalDockerSandboxClient } from "../../sandbox/supervisor.js";
import { InMemoryVolumeNameLock } from "../../sandbox/volume-name-lock.js";
import { handoverWork } from "../../test/handover-work.js";
import { handoverAfter } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import type { CodingStore } from "../coding/store/index.js";
import { orchestrationCutovers } from "../store/schema.js";
import { behindHandoverFence } from "./handover-fence.js";
import { rearmCodingTasks } from "./rearm-coding-tasks.js";

/**
 * The step over the real `LocalDockerSandboxClient`, its rows in PGlite and a
 * fake daemon: that a handover another boot completed stops a teardown between
 * two effects holds only for the step and the client together.
 */

const TASK_ID = "019d0000-0000-7000-8000-00000000f00e";
const EFFECTS = ["kill", "container", "network", "volume"] as const;
type Effect = (typeof EFFECTS)[number];

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let work: ReturnType<typeof handoverWork>;
let askpassBaseDir: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  work = handoverWork(db, tx);
});
beforeEach(() => {
  askpassBaseDir = mkdtempSync(join(tmpdir(), "cogmo-rearm-teardown-"));
});
afterEach(async () => {
  rmSync(askpassBaseDir, { recursive: true, force: true });
  await truncateAll(db);
});
afterAll(() => close());

/** A daemon that records each effect it runs, then calls `after` with it. */
function daemon(labels: Record<string, string>, after: (effect: Effect) => Promise<void>) {
  const ran: Effect[] = [];
  const effect = (name: Effect) => async () => {
    ran.push(name);
    await after(name);
  };
  const docker = mock<DockerFacade>();
  docker.info.mockResolvedValue({ Runtimes: { runc: {} } });
  const container = mock<DockerContainer>();
  container.kill.mockImplementation(effect("kill"));
  container.remove.mockImplementation(effect("container"));
  docker.getContainer.mockReturnValue(container);
  docker.listNetworks.mockResolvedValue([{ Id: "net", Created: "", Labels: labels }]);
  docker.getNetwork.mockReturnValue({ remove: effect("network") });
  const volume = mock<DockerVolume>();
  volume.inspect.mockResolvedValue({ Name: "vol", Labels: labels });
  volume.remove.mockImplementation(effect("volume"));
  docker.getVolume.mockReturnValue(volume);
  return { docker, ran };
}

/** A parked task's re-arm behind the fence, the handover `done` once the daemon has run `last`. */
async function rearmUntil(last: Effect | null) {
  const store = new DrizzleSandboxStore();
  const instance = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
  const labels = {
    [LABEL_MANAGED]: "true",
    [LABEL_INSTANCE]: instance.id,
    [LABEL_ROOT_TASK]: TASK_ID,
  };
  const object = {
    parentId: null,
    rootTaskId: TASK_ID,
    labels,
    ttlExpiresAt: new Date(Date.now() + 60_000),
    instanceId: instance.id,
  };
  await tx(async (trx) => {
    await store.insertContainer(trx, {
      ...object,
      dockerId: "root",
      depth: 0,
      image: "alpine",
      runtime: "runc",
      resourceLimits: { cpus: 1, memory_bytes: 1024, pids: 64 },
    });
    await store.insertNetwork(trx, { ...object, dockerId: "net", depth: 1 });
    await store.insertVolume(trx, { ...object, dockerId: "vol", depth: 1 });
  });
  const askpass = join(askpassBaseDir, TASK_ID);
  mkdirSync(askpass);
  writeFileSync(join(askpass, "pat"), "github_pat_fixture");

  const handoverId = await work.handoverRow("rearming");
  const { docker, ran } = daemon(labels, async (effect) => {
    if (effect !== last) return;
    await db
      .update(orchestrationCutovers)
      .set({ status: "done" })
      .where(eq(orchestrationCutovers.id, handoverId));
  });
  const sandbox = await LocalDockerSandboxClient.create({
    docker,
    store,
    runInTx: tx,
    instanceId: instance.id,
    volumeNameLock: new InMemoryVolumeNameLock(),
    askpassBaseDir,
  });
  const coding = mock<CodingStore>();
  coding.listTasksForCutover.mockResolvedValue([
    {
      id: TASK_ID,
      status: "pending_verify",
      triggerSource: "user",
      planApprovedAt: null,
      presubmitFixPasses: 0,
      claimedByRunId: "run-1",
    },
  ]);
  work.dispatcher.emit.mockClear();
  const rearmed = await behindHandoverFence(
    { runInTx: tx, store: work.agentStore },
    handoverId,
    (fence) =>
      rearmCodingTasks(
        {
          ...work.stepsDeps.coding,
          store: coding,
          runInTx: fence.runInTx,
          fence,
          dispatcher: work.dispatcher,
          owedEvents: work.stepsDeps.owedEvents,
          codingSandbox: { kind: "configured", sandbox, askpassBaseDir },
        },
        handoverAfter(handoverId),
      ),
  );
  const objects = await db.select().from(sandboxObjects);
  const statusOf = (kind: "network" | "volume") =>
    objects.filter((row) => row.kind === kind).map(({ status }) => status);
  return {
    rearmed,
    ran,
    askpassKept: existsSync(askpass),
    rows: {
      container: (await db.select().from(containers)).map(({ status }) => status),
      network: statusOf("network"),
      volume: statusOf("volume"),
    },
    stamped: coding.setTaskSandboxDeletedAt.mock.calls.length,
    sent: work.dispatcher.emit.mock.calls.length,
  };
}

describe("a parked task's teardown behind the handover's fence", () => {
  it("runs every effect, then sends the task's trigger, while the handover is rearming", async () => {
    expect(await rearmUntil(null)).toEqual({
      rearmed: ok(ok(1)),
      ran: [...EFFECTS],
      askpassKept: false,
      rows: { container: ["reaped"], network: ["reaped"], volume: ["reaped"] },
      stamped: 1,
      sent: 1,
    });
  });

  it.each([
    ["kill", { container: ["starting"], network: ["created"], volume: ["created"] }],
    ["container", { container: ["starting"], network: ["created"], volume: ["created"] }],
    ["network", { container: ["reaped"], network: ["created"], volume: ["created"] }],
    ["volume", { container: ["reaped"], network: ["reaped"], volume: ["created"] }],
  ] as const)(
    "runs nothing after the %s effect once the handover has moved",
    async (last, rows) => {
      expect(await rearmUntil(last)).toEqual({
        rearmed: err("done"),
        ran: EFFECTS.slice(0, EFFECTS.indexOf(last) + 1),
        askpassKept: true,
        rows,
        stamped: 0,
        sent: 0,
      });
    },
  );
});
