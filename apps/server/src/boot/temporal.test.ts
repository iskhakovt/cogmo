import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import type { CheckNamespaceDeps } from "../agent/cutover/check-namespace.js";
import { turnAttemptKeys } from "../agent/handle-message/attempt-keys.js";
import type { EventPublisher } from "../inngest/durable.js";
import { inngest } from "../inngest/index.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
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
  withTemporalClient,
} from "./temporal.js";

vi.mock("../temporal/client.js", () => ({ connectTemporal: vi.fn() }));
vi.mock("../inngest/index.js", () => ({ inngest: { send: vi.fn() } }));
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
  vi.mocked(inngest.send).mockResolvedValue({ ids: ["inngest-1"] });
  vi.mocked(connectTemporal).mockResolvedValue(temporalConnection());
});

describe("withPublisher", () => {
  it("sends to Inngest alone, without connecting to Temporal, when no registered function concerns the events", async () => {
    await withPublisher(handedTo("namespace-1"), [], (publisher) =>
      publisher.send(REFRESH).then(() => undefined),
    );

    expect(connectTemporal).not.toHaveBeenCalled();
    expect(inngest.send).toHaveBeenCalledWith(REFRESH);
  });

  it("connects to Temporal for an event a registered function concerns, and closes it afterwards", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);
    const functions = [
      defineFunction({ id: "refresh", trigger: REFRESH.name, workflowType: "refreshWorkflow" }),
    ];

    await withPublisher(handedTo("namespace-1"), functions, (publisher) =>
      publisher.send(REFRESH).then(() => undefined),
    );

    expect(connectTemporal).toHaveBeenCalledTimes(1);
    expect(inngest.send).toHaveBeenCalledWith(REFRESH);
    expect(temporal.client.workflow.start).toHaveBeenCalledWith(
      "refreshWorkflow",
      expect.objectContaining({ workflowId: expect.stringContaining("refresh") }),
    );
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("opens one connection for overlapping sends, and closes it", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);
    const functions = [
      defineFunction({ id: "refresh", trigger: REFRESH.name, workflowType: "refreshWorkflow" }),
    ];

    await withPublisher(handedTo("namespace-1"), functions, async (publisher) => {
      await Promise.all([publisher.send(REFRESH), publisher.send({ ...REFRESH, id: "refresh-2" })]);
    });

    expect(connectTemporal).toHaveBeenCalledTimes(1);
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("closes the connection when publishing fails", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);
    vi.mocked(inngest.send).mockRejectedValue(new Error("inngest down"));
    const functions = [
      defineFunction({ id: "refresh", trigger: REFRESH.name, workflowType: "refreshWorkflow" }),
    ];

    await expect(
      withPublisher(handedTo("namespace-1"), functions, (publisher) =>
        publisher.send(REFRESH).then(() => undefined),
      ),
    ).rejects.toThrow("inngest down");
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
      publisher.send(REFRESH).then(() => undefined),
    );

    await expect(sent).rejects.toThrow(BootCheckError);
    await expect(sent).rejects.toThrow(/namespace-0.*namespace-1.*cogmo temporal rebuild/);
    expect(inngest.send).not.toHaveBeenCalled();
    expect(temporal.client.workflow.start).not.toHaveBeenCalled();
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });

  it("publishes on a database no boot has handed over", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    await withPublisher(handedTo(null), functions, (publisher) =>
      publisher.send(REFRESH).then(() => undefined),
    );

    expect(temporal.client.workflow.start).toHaveBeenCalledTimes(1);
  });
});

describe("rebuildNamespace", () => {
  it("reads as a refusal to run again when the server can't count yet", async () => {
    const temporal = Object.assign(temporalConnection(), { namespaceId: "namespace-1" });
    temporal.client.withDeadline.mockRejectedValue(new Error("Namespace cogmo is not found."));

    await expect(rebuildNamespace(temporal).contents()).rejects.toThrow(BootCheckError);
    await expect(rebuildNamespace(temporal).contents()).rejects.toThrow(
      /Namespace cogmo is not found.*run `cogmo temporal rebuild` again/,
    );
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
});
