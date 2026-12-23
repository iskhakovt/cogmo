import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import type { CheckNamespaceDeps } from "../agent/cutover/check-namespace.js";
import { turnAttemptKeys } from "../agent/handle-message/attempt-keys.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import { createRegistry, defineFunction } from "../temporal/flow/define.js";
import type { Dispatcher } from "../temporal/flow/dispatcher.js";
import { reconcileSchedules } from "../temporal/flow/schedules.js";
import { createTemporalWorker, type TemporalWorker } from "../temporal/worker.js";
import { fakeRunInTx } from "../test/factories.js";
import { BootCheckError, independentProbeContext } from "./checks.js";
import {
  connectOrchestration,
  rebuildNamespace,
  startTemporalWorker,
  withPublisher,
  withRebuildNamespace,
  withTemporalClient,
} from "./temporal.js";

vi.mock("../temporal/client.js", () => ({ connectTemporal: vi.fn() }));
vi.mock("../temporal/flow/schedules.js", () => ({ reconcileSchedules: vi.fn() }));
vi.mock("../temporal/worker.js", () => ({
  createTemporalWorker: vi.fn(),
  productionWorkflowBundle: vi.fn(async () => ({ codePath: "bundle.js" })),
}));

const REFRESH = {
  name: "model-catalog/refresh.requested",
  id: "refresh-1",
  data: {},
} as const;

function temporalConnection() {
  const temporal = mockDeep<TemporalConnection>();
  temporal.connection.withDeadline.mockImplementation((_deadline, fn) => fn());
  temporal.connection.workflowService.describeNamespace.mockResolvedValue(
    mock<DescribeNamespaceResponse>({ namespaceInfo: { id: "namespace-1" } }),
  );
  return temporal;
}

type DescribeNamespaceResponse = Awaited<
  ReturnType<TemporalConnection["connection"]["workflowService"]["describeNamespace"]>
>;

/** A database whose work is `namespaceId`'s, or that no boot has handed over. */
function handedTo(namespaceId: string | null): CheckNamespaceDeps {
  const store = mock<CheckNamespaceDeps["store"]>();
  store.findCurrentCutover.mockResolvedValue(
    namespaceId === null
      ? undefined
      : {
          id: "cutover-1",
          kind: "inngest_to_temporal",
          status: "done",
          namespaceId,
          createdAt: new Date("2026-12-08T12:00:00Z"),
        },
  );
  return { runInTx: fakeRunInTx, store };
}

beforeEach(() => {
  vi.mocked(connectTemporal).mockResolvedValue(temporalConnection());
});

describe("withPublisher", () => {
  const functions = [
    defineFunction({ id: "refresh", trigger: REFRESH.name, workflowType: "refreshWorkflow" }),
  ];

  it("starts the function an event triggers, then closes the connection", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    await withPublisher(handedTo("namespace-1"), functions, (publisher) => publisher.send(REFRESH));

    expect(connectTemporal).toHaveBeenCalledTimes(1);
    expect(temporal.client.workflow.start).toHaveBeenCalledWith(
      "refreshWorkflow",
      expect.objectContaining({ workflowId: expect.stringContaining("refresh") }),
    );
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("closes the connection when publishing fails", async () => {
    const temporal = temporalConnection();
    temporal.client.workflow.start.mockRejectedValue(new Error("temporal down"));
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    await expect(
      withPublisher(handedTo("namespace-1"), functions, (publisher) => publisher.send(REFRESH)),
    ).rejects.toThrow("temporal down");
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });
});

describe("withPublisher on a namespace", () => {
  const functions = [
    defineFunction({ id: "refresh", trigger: REFRESH.name, workflowType: "refreshWorkflow" }),
  ];

  it("refuses one the work wasn't handed to: nothing is sent, and the connection closes", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    const sent = withPublisher(handedTo("namespace-0"), functions, (publisher) =>
      publisher.send(REFRESH),
    );

    await expect(sent).rejects.toThrow(BootCheckError);
    await expect(sent).rejects.toThrow(/namespace-0.*namespace-1.*cogmo temporal rebuild/);
    expect(temporal.client.workflow.start).not.toHaveBeenCalled();
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("publishes on a database no boot has handed over", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    await withPublisher(handedTo(null), functions, (publisher) => publisher.send(REFRESH));

    expect(temporal.client.workflow.start).toHaveBeenCalledTimes(1);
  });
});

describe("rebuildNamespace", () => {
  it("answers a count the server can't take yet as unreadable, with why", async () => {
    const temporal = Object.assign(temporalConnection(), { namespaceId: "namespace-1" });
    temporal.client.withDeadline.mockRejectedValue(new Error("Namespace cogmo is not found."));

    expect(await rebuildNamespace(temporal).contents()).toEqual(
      err({
        kind: "namespace_unreadable",
        reason: expect.stringContaining("Namespace cogmo is not found"),
      }),
    );
  });
});

describe("withRebuildNamespace", () => {
  it("hands over the namespace and closes the connection after the callback", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    expect(await withRebuildNamespace(async ({ id }) => id)).toEqual(ok("namespace-1"));
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("answers the boot check's refusal as a value, and lets the callback's error through", async () => {
    vi.mocked(connectTemporal).mockRejectedValue(new Error("received fatal alert: UnknownCA"));
    const use = vi.fn();
    const refused = await withRebuildNamespace(use);
    expect(refused._unsafeUnwrapErr()).toEqual({
      kind: "temporal_unusable",
      reason: expect.stringContaining("failed the TLS handshake"),
    });
    expect(use).not.toHaveBeenCalled();

    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);
    await expect(
      withRebuildNamespace(() => Promise.reject(new Error("callback failed"))),
    ).rejects.toThrow("callback failed");
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });
});

describe("withTemporalClient", () => {
  it("hands the connection to its callback and closes it after the callback's result", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    const result = await withTemporalClient(async (connection) => {
      expect(connection.client).toBe(temporal.client);
      expect(connection.namespaceId).toBe("namespace-1");
      expect(temporal.close).not.toHaveBeenCalled();
      return "answered";
    });

    expect(result).toBe("answered");
    expect(connectTemporal).toHaveBeenCalledTimes(1);
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("closes the connection when the callback rejects", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    await expect(
      withTemporalClient(() => Promise.reject(new Error("update failed"))),
    ).rejects.toThrow("update failed");
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });
});

describe("connectOrchestration", () => {
  const CERTIFICATE = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

  it("connects with the TLS options its env names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "temporal-tls-"));
    onTestFinished(() => rmSync(dir, { recursive: true }));
    const ca = join(dir, "ca.pem");
    writeFileSync(ca, CERTIFICATE);

    await connectOrchestration(
      {
        address: "temporal:7233",
        namespace: "cogmo",
        tls: {
          TEMPORAL_TLS: true,
          TEMPORAL_TLS_CA_FILE: ca,
          TEMPORAL_TLS_SERVER_NAME: "temporal.internal",
        },
      },
      independentProbeContext(),
    );

    expect(connectTemporal).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "temporal:7233",
        tls: {
          serverRootCACertificate: Buffer.from(CERTIFICATE),
          serverNameOverride: "temporal.internal",
        },
      }),
    );
  });

  it("fails before connecting when a TLS file can't be read", async () => {
    const missing = join(tmpdir(), "temporal-tls-missing", "ca.pem");

    const checked = connectOrchestration(
      {
        address: "temporal:7233",
        namespace: "cogmo",
        tls: { TEMPORAL_TLS: true, TEMPORAL_TLS_CA_FILE: missing },
      },
      independentProbeContext(),
    );

    await expect(checked).rejects.toThrow(BootCheckError);
    await expect(checked).rejects.toThrow(/TEMPORAL_TLS_CA_FILE .* can't be read: .*ENOENT/);
    expect(connectTemporal).not.toHaveBeenCalled();
  });
});

describe("startTemporalWorker", () => {
  it("gives the worker the turn's attempt keys", async () => {
    vi.mocked(reconcileSchedules).mockResolvedValue({ created: [], updated: [], deleted: [] });
    const worker = mock<TemporalWorker>();
    worker.run.mockResolvedValue(undefined);
    vi.mocked(createTemporalWorker).mockResolvedValue(worker);

    await startTemporalWorker(
      {
        temporal: Object.assign(temporalConnection(), { namespaceId: "namespace-1" }),
        registry: createRegistry([]),
        dispatcher: mock<Dispatcher>(),
        publisher: mock<EventPublisher>(),
      },
      [],
      1000,
    );

    expect(createTemporalWorker).toHaveBeenCalledWith(
      expect.objectContaining({ attemptKeys: turnAttemptKeys }),
    );
  });

  it("polls and schedules on the fixed task queue, whatever TEMPORAL_TASK_QUEUE says", async () => {
    vi.stubEnv("TEMPORAL_TASK_QUEUE", "elsewhere");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.mocked(reconcileSchedules).mockResolvedValue({ created: [], updated: [], deleted: [] });
    const worker = mock<TemporalWorker>();
    worker.run.mockResolvedValue(undefined);
    vi.mocked(createTemporalWorker).mockResolvedValue(worker);
    // The environment is parsed on import.
    vi.resetModules();
    const fresh = await import("./temporal.js");

    await fresh.startTemporalWorker(
      {
        temporal: Object.assign(temporalConnection(), { namespaceId: "namespace-1" }),
        registry: createRegistry([]),
        dispatcher: mock<Dispatcher>(),
        publisher: mock<EventPublisher>(),
      },
      [],
      1000,
    );

    const onTheQueue = expect.objectContaining({ taskQueue: "cogmo" });
    expect(createTemporalWorker).toHaveBeenCalledWith(onTheQueue);
    expect(reconcileSchedules).toHaveBeenCalledWith(onTheQueue);
  });
});
