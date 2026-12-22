import { afterEach, describe, expect, it, vi } from "vitest";
import { mockDeep } from "vitest-mock-extended";
import { readStalledWorkflows, type VisibilityConnection } from "./stalled-workflows.js";

const NOW = new Date("2026-12-22T09:00:00.000Z");
const QUERY =
  'ExecutionStatus = "Running" AND TemporalReportedProblems IN ("category=WorkflowTaskFailed", "category=WorkflowTaskTimedOut")';

function connectionTo(server: {
  reportsProblems: boolean | null;
  stalled: number;
}): ReturnType<typeof mockDeep<VisibilityConnection>> {
  const connection = mockDeep<VisibilityConnection>();
  connection.withDeadline.mockImplementation((_deadline, fn) => fn());
  connection.workflowService.describeNamespace.mockResolvedValue({
    namespaceInfo: { capabilities: { reportedProblemsSearchAttribute: server.reportsProblems } },
  });
  connection.workflowService.countWorkflowExecutions.mockResolvedValue({
    count: { toNumber: () => server.stalled },
  });
  return connection;
}

describe("readStalledWorkflows", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts the namespace's running workflows with failing tasks and names a few", async () => {
    vi.useFakeTimers({ now: NOW });
    const connection = connectionTo({ reportsProblems: true, stalled: 7 });
    connection.workflowService.listWorkflowExecutions.mockResolvedValue({
      executions: [{ execution: { workflowId: "lane:chat:0194a000" }, type: { name: "lane" } }],
    });

    expect(await readStalledWorkflows({ connection, namespace: "cogmo" }, 10_000)).toEqual({
      kind: "reported",
      count: 7,
      sample: [{ workflowId: "lane:chat:0194a000", workflowType: "lane" }],
    });

    const { countWorkflowExecutions, listWorkflowExecutions } = connection.workflowService;
    expect(countWorkflowExecutions).toHaveBeenCalledWith({ namespace: "cogmo", query: QUERY });
    expect(listWorkflowExecutions).toHaveBeenCalledWith({
      namespace: "cogmo",
      query: QUERY,
      pageSize: 3,
    });
    expect(connection.withDeadline).toHaveBeenCalledExactlyOnceWith(
      NOW.getTime() + 10_000,
      expect.any(Function),
    );
  });

  it("reports none without listing when the count is 0", async () => {
    const connection = connectionTo({ reportsProblems: true, stalled: 0 });
    expect(await readStalledWorkflows({ connection, namespace: "cogmo" }, 10_000)).toEqual({
      kind: "reported",
      count: 0,
      sample: [],
    });
    expect(connection.workflowService.listWorkflowExecutions).not.toHaveBeenCalled();
  });

  it("reports the count without a sample when only the listing fails", async () => {
    const connection = connectionTo({ reportsProblems: true, stalled: 1 });
    connection.workflowService.listWorkflowExecutions.mockRejectedValue(new Error("unavailable"));
    expect(await readStalledWorkflows({ connection, namespace: "cogmo" }, 10_000)).toEqual({
      kind: "reported",
      count: 1,
      sample: null,
    });
  });

  it.each([
    { reportsProblems: false, stalled: 0 },
    { reportsProblems: null, stalled: 0 },
    { reportsProblems: false, stalled: 2 },
  ])(
    "is unsupported when the capability is $reportsProblems and the count $stalled",
    async (server) => {
      const connection = connectionTo(server);
      expect(await readStalledWorkflows({ connection, namespace: "cogmo" }, 10_000)).toEqual({
        kind: "unsupported",
      });
    },
  );

  it("rejects when a request fails", async () => {
    const connection = connectionTo({ reportsProblems: true, stalled: 0 });
    connection.workflowService.countWorkflowExecutions.mockRejectedValue(new Error("unavailable"));
    await expect(readStalledWorkflows({ connection, namespace: "cogmo" }, 10_000)).rejects.toThrow(
      "unavailable",
    );
  });
});
