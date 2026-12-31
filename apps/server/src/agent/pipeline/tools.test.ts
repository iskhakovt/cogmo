import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { toolCallContext } from "../../test/factories.js";
import type { Service } from "../service.js";
import type { PipelinesService } from "./pipelines-service.js";
import {
  activatePipelineTool,
  definePipelineTool,
  listPipelinesTool,
  PIPELINE_TOOL_NAMES,
  startPipelineTool,
} from "./tools.js";

// Optional sub-namespace caveat (see .agents/rules/testing.md): mock<Service>()
// auto-mocks `pipelines` on access, so the absent-namespace test hand-builds
// the stub with conditional spread instead.
function serviceWith(pipelines?: PipelinesService): Service {
  return {
    memory: mock<Service["memory"]>(),
    files: mock<Service["files"]>(),
    coreMemory: mock<Service["coreMemory"]>(),
    ...(pipelines !== undefined && { pipelines }),
  };
}

const DESCRIPTION = "when I say go: gather context, draft a plan, gate on approval, implement";

describe("define_pipeline", () => {
  it("returns the preview and says activating asks the user", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.define.mockResolvedValue(
      ok({ id: "d1", name: "issue-to-pr", version: 1, preview: "Pipeline: issue-to-pr" }),
    );

    const result = await definePipelineTool.handler(
      { description: DESCRIPTION },
      serviceWith(pipelines),
    );

    expect(JSON.parse(result._unsafeUnwrap())).toMatchObject({
      ok: true,
      preview: expect.stringContaining("issue-to-pr"),
      nextStep: expect.stringContaining("button to activate it"),
    });
    expect(pipelines.define).toHaveBeenCalledWith({ sourceText: DESCRIPTION });
  });

  it("passes the call's signal to the compile", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.define.mockResolvedValue(
      ok({ id: "d1", name: "issue-to-pr", version: 1, preview: "preview" }),
    );
    const ctx = toolCallContext("k");

    await definePipelineTool.handler({ description: DESCRIPTION }, serviceWith(pipelines), ctx);

    expect(pipelines.define).toHaveBeenCalledWith({ sourceText: DESCRIPTION, signal: ctx.signal });
  });

  it("rejects compile issues as a clarification ask", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.define.mockResolvedValue(
      err({
        kind: "compile_failed",
        issues: [{ path: "trigger.source", message: "no external event sources" }],
      }),
    );

    const result = await definePipelineTool.handler(
      { description: DESCRIPTION },
      serviceWith(pipelines),
    );

    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain("- trigger.source: no external event sources");
    expect(message).toContain("Ask the user to clarify");
  });

  it.each([
    [
      { kind: "source_too_long", length: 9000, maxLength: 4000 } as const,
      "Description is 9000 chars; the limit is 4000. Summarize the workflow and retry.",
    ],
    [
      { kind: "definition_cap_exceeded", current: 50, limit: 50 } as const,
      "Definition cap reached (50/50). The user must remove pipelines before defining more.",
    ],
  ])("rejects %o with its explanation", async (error, expected) => {
    const pipelines = mock<PipelinesService>();
    pipelines.define.mockResolvedValue(err(error));

    const result = await definePipelineTool.handler(
      { description: DESCRIPTION },
      serviceWith(pipelines),
    );

    expect(result._unsafeUnwrapErr().message).toBe(expected);
  });
});

describe("pipeline tools without the pipelines namespace", () => {
  it.each([
    { tool: definePipelineTool, input: { description: DESCRIPTION } },
    { tool: activatePipelineTool, input: { name: "issue-to-pr" } },
    { tool: listPipelinesTool, input: {} },
    { tool: startPipelineTool, input: { name: "issue-to-pr" } },
  ])("$tool.name rejects with a clear message", async ({ tool, input }) => {
    const result = await tool.handler(input, serviceWith());
    expect(result._unsafeUnwrapErr().message).toBe("Pipelines are unavailable in this context.");
  });
});

describe("activate_pipeline", () => {
  it("says the user has yet to activate the version it asked about", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.requestActivation.mockResolvedValue(
      ok({ name: "issue-to-pr", version: 2, status: "requested" }),
    );

    const result = await activatePipelineTool.handler(
      { name: "issue-to-pr" },
      serviceWith(pipelines),
    );

    expect(JSON.parse(result._unsafeUnwrap())).toMatchObject({
      ok: true,
      name: "issue-to-pr",
      version: 2,
      status: "requested",
      note: expect.stringContaining("Not active yet"),
    });
  });

  it.each([
    ["no_channel", "cogmo pipeline activate issue-to-pr --revision 2"],
    ["post_failed", "Try again"],
  ] as const)("rejects a preview nobody was shown: %s", async (reason, says) => {
    const pipelines = mock<PipelinesService>();
    pipelines.requestActivation.mockResolvedValue(
      err({ kind: "activation_not_shown", name: "issue-to-pr", version: 2, reason }),
    );
    const result = await activatePipelineTool.handler(
      { name: "issue-to-pr" },
      serviceWith(pipelines),
    );
    expect(result._unsafeUnwrapErr().message).toContain(says);
  });

  it("rejects not_found with a pointer to list_pipelines", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.requestActivation.mockResolvedValue(err({ kind: "not_found", name: "ghost" }));

    const result = await activatePipelineTool.handler({ name: "ghost" }, serviceWith(pipelines));

    expect(result._unsafeUnwrapErr().message).toBe(
      'No pipeline named "ghost". Use list_pipelines to see what exists.',
    );
  });
});

describe("list_pipelines", () => {
  it("renders an empty-state message", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.list.mockResolvedValue([]);
    const result = await listPipelinesTool.handler({}, serviceWith(pipelines));
    expect(result._unsafeUnwrap()).toBe("No pipelines defined yet.");
  });

  it("is a pure read", () => {
    expect(listPipelinesTool.sideEffectful).toBe(false);
    expect(listPipelinesTool.parallelSafe).toBe(true);
  });
});

describe("start_pipeline", () => {
  const started = {
    runId: "run-1",
    conversationId: "conv-run",
    name: "issue-to-pr",
    version: 2,
    firstStage: "gather-context",
    recovered: false,
  };

  it("starts the named pipeline keyed on the durable call, and says where the run continues", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.start.mockResolvedValue(ok(started));

    const result = await startPipelineTool.handler(
      { name: "issue-to-pr" },
      serviceWith(pipelines),
      { ...toolCallContext("turn-7:iter-1:0"), turnId: "turn-7" },
    );

    expect(pipelines.start).toHaveBeenCalledWith({
      name: "issue-to-pr",
      idempotencyKey: "start_pipeline:turn-7:iter-1:0",
      originTurnId: "turn-7",
    });
    expect(JSON.parse(result._unsafeUnwrap())).toMatchObject({
      ok: true,
      runId: "run-1",
      version: 2,
      firstStage: "gather-context",
      note: expect.stringContaining("/chat/conv-run"),
    });
  });

  it("starts an unkeyed run outside a retrying context", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.start.mockResolvedValue(ok(started));

    await startPipelineTool.handler({ name: "issue-to-pr" }, serviceWith(pipelines));

    expect(pipelines.start).toHaveBeenCalledWith({ name: "issue-to-pr", originTurnId: null });
  });

  it("starts nothing once the call's signal has aborted", async () => {
    const pipelines = mock<PipelinesService>();
    pipelines.start.mockResolvedValue(ok(started));
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await expect(
      startPipelineTool.handler(
        { name: "issue-to-pr" },
        serviceWith(pipelines),
        toolCallContext("k", { signal: controller.signal }),
      ),
    ).rejects.toThrow("cancelled");
    expect(pipelines.start).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: "not_active", name: "issue-to-pr" } as const, "has no active version"],
    [
      {
        kind: "unsupported_features",
        name: "issue-to-pr",
        features: ['loop on stage "implement"', "cron trigger"],
      } as const,
      'loop on stage "implement", cron trigger',
    ],
    [{ kind: "no_reachable_channel" } as const, "No channel can reach the user"],
    [{ kind: "no_gate_channel" } as const, "none of the user's reachable channels can show them"],
    [
      { kind: "chat_left", gates: false } as const,
      "The pipeline was not started. The user has left the chat that asked for it",
    ],
    [{ kind: "chat_left", gates: true } as const, "can show its approval buttons"],
    [{ kind: "runs_unavailable" } as const, "aren't available"],
  ])("rejects %o for the model", async (error, expected) => {
    const pipelines = mock<PipelinesService>();
    pipelines.start.mockResolvedValue(err(error));

    const result = await startPipelineTool.handler({ name: "issue-to-pr" }, serviceWith(pipelines));

    expect(result._unsafeUnwrapErr().message).toContain(expected);
  });

  it("is excluded from stage tool allowlists with the other pipeline tools", () => {
    expect(PIPELINE_TOOL_NAMES).toEqual([
      "define_pipeline",
      "activate_pipeline",
      "list_pipelines",
      "start_pipeline",
    ]);
  });
});
