import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep } from "vitest-mock-extended";
import { inngest } from "../inngest/index.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
import { defineFunction } from "../temporal/flow/define.js";
import { withPublisher } from "./temporal.js";

vi.mock("../temporal/client.js", () => ({ connectTemporal: vi.fn() }));
vi.mock("../inngest/index.js", () => ({ inngest: { send: vi.fn() } }));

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
