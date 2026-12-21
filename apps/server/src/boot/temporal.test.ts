import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import { turnAttemptKeys } from "../agent/handle-message/attempt-keys.js";
import type { EventPublisher } from "../inngest/durable.js";
import { inngest } from "../inngest/index.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
import { createRegistry, defineFunction } from "../temporal/flow/define.js";
import type { Dispatcher } from "../temporal/flow/dispatcher.js";
import { reconcileSchedules } from "../temporal/flow/schedules.js";
import { createTemporalWorker, type TemporalWorker } from "../temporal/worker.js";
import { BootCheckError, independentProbeContext } from "./checks.js";
import {
  connectOrchestration,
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
  return temporal;
}

beforeEach(() => {
  vi.mocked(inngest.send).mockResolvedValue({ ids: ["inngest-1"] });
  vi.mocked(connectTemporal).mockResolvedValue(temporalConnection());
});

describe("withPublisher", () => {
  it("sends to Inngest alone, without connecting to Temporal, when no registered function concerns the events", async () => {
    await withPublisher([], (publisher) => publisher.send(REFRESH).then(() => undefined));

    expect(connectTemporal).not.toHaveBeenCalled();
    expect(inngest.send).toHaveBeenCalledWith(REFRESH);
  });

  it("connects to Temporal for an event a registered function concerns, and closes it afterwards", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);
    const functions = [
      defineFunction({ id: "refresh", trigger: REFRESH.name, workflowType: "refreshWorkflow" }),
    ];

    await withPublisher(functions, (publisher) => publisher.send(REFRESH).then(() => undefined));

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

    await withPublisher(functions, async (publisher) => {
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
      withPublisher(functions, (publisher) => publisher.send(REFRESH).then(() => undefined)),
    ).rejects.toThrow("inngest down");
    expect(temporal.close).toHaveBeenCalledTimes(1);
  });
});

describe("withTemporalClient", () => {
  it("hands the connection to its callback and closes it after the callback's result", async () => {
    const temporal = temporalConnection();
    vi.mocked(connectTemporal).mockResolvedValue(temporal);

    const result = await withTemporalClient(async (connection) => {
      expect(connection).toBe(temporal);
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
        temporal: temporalConnection(),
        registry: createRegistry([]),
        dispatcher: mock<Dispatcher>(),
        publisher: mock<EventPublisher>(),
      },
      {},
      1000,
    );

    expect(createTemporalWorker).toHaveBeenCalledWith(
      expect.objectContaining({ attemptKeys: turnAttemptKeys }),
    );
  });
});
