import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { externalContent } from "../agent/envelope.js";
import type { Service } from "../agent/service.js";
import type { ToolSpec } from "../agent/tools.js";
import { toolCallContext } from "../test/factories.js";
import type { SkillRunner, SkillToolDef } from "./runner.js";
import {
  buildSkillToolSpec,
  buildSkillTools,
  composeTurnTools,
  mergeBuiltInsAndSkillTools,
} from "./skill-tool-builder.js";

function makeRunner(overrides: Partial<SkillRunner> = {}): SkillRunner {
  return {
    register: vi.fn(),
    checkRegister: vi.fn(),
    registerDraft: vi.fn(),
    approveDeploy: vi.fn(),
    denyDeploy: vi.fn(),
    rollback: vi.fn(),
    rollbackDeploy: vi.fn(),
    loadDeployOutcome: vi.fn(),
    loadRunResult: vi.fn(),
    mirrorStatus: vi.fn(),
    deregister: vi.fn(),
    enable: vi.fn(),
    listAll: vi.fn().mockResolvedValue([]),
    listToolDefs: vi.fn().mockResolvedValue([]),
    invoke: vi.fn(),
    ...overrides,
  };
}

/** The turn's scoped service and user, which a skill run acts through. */
const TURN_SERVICE = mock<Service>();
const TURN = { userId: "user-7", profileId: "profile-7" };

const ECHO_DEF: SkillToolDef = {
  name: "echo",
  description: "Echo a number, plus one.",
  inputs: { type: "object", properties: { x: { type: "integer" } }, required: ["x"] },
  tier: "wasm",
  riskTier: "notify",
  gitSha: "abcdef0",
};

describe("buildSkillToolSpec", () => {
  it("translates a SkillToolDef into a ToolSpec with the manifest's name + schema", () => {
    const runner = makeRunner();
    const spec = buildSkillToolSpec(ECHO_DEF, runner, TURN);
    expect(spec.name).toBe("echo");
    expect(spec.description).toBe("Echo a number, plus one.");
    expect(spec.inputSchema).toEqual(ECHO_DEF.inputs);
    // A retry resumes from the `skill_runs` recovery point under the same key.
    expect(spec.retry).toBe("safe");
  });

  it("handler runs the skill as the turn's user, through the turn's scoped service", async () => {
    const invoke = vi.fn().mockResolvedValue(
      ok({
        runId: "run-1",
        status: "success",
        output: { echo: 8 },
      }),
    );
    const runner = makeRunner({ invoke });
    const spec = buildSkillToolSpec(ECHO_DEF, runner, TURN);

    const result = (await spec.handler({ x: 7 }, TURN_SERVICE))._unsafeUnwrap();
    expect(invoke).toHaveBeenCalledWith({
      name: "echo",
      inputs: { x: 7 },
      trigger: "manual",
      runAs: { userId: "user-7", profileId: "profile-7", service: TURN_SERVICE },
    });
    expect(result).toBe(externalContent('{"ok":true,"runId":"run-1","output":{"echo":8}}'));
  });

  it("handler keys the run on the call and passes it the call's signal", async () => {
    const invoke = vi.fn().mockResolvedValue(ok({ runId: "run-1", status: "success" }));
    const spec = buildSkillToolSpec(ECHO_DEF, makeRunner({ invoke }), TURN);
    const ctx = toolCallContext("inbound-1:i1:p0:abc");

    await spec.handler({ x: 7 }, TURN_SERVICE, ctx);

    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "skill-tool:inbound-1:i1:p0:abc",
        signal: ctx.signal,
      }),
    );
  });

  it("handler rejects with the run's error on a runner error result (not a throw)", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue(
        ok({ runId: "run-2", status: "error", errorKind: "skill_raised", error: "kaboom" }),
      );
    const runner = makeRunner({ invoke });
    const spec = buildSkillToolSpec(ECHO_DEF, runner, TURN);

    const rejection = (await spec.handler({ x: 1 }, TURN_SERVICE))._unsafeUnwrapErr();
    expect(rejection.message).toBe(
      `skill echo failed (run run-2, skill_raised): ${externalContent("kaboom")}`,
    );
  });

  it.each([
    [
      { errorKind: "result_lost", error: "no result by its deadline" },
      `skill echo lost its result (run run-3, result_lost): ${externalContent("no result by its deadline")}. It may have done everything, nothing, or stopped partway. Do not run it again on your own: tell the user what was attempted and ask them to check the result before deciding.`,
    ],
    [
      { errorKind: "runtime_unavailable", error: "pool disposed" },
      `skill echo hit a temporary failure (run run-3, runtime_unavailable): ${externalContent("pool disposed")}. A later attempt may succeed.`,
    ],
    [
      { errorKind: "output_invalid", error: "echo must be an integer", output: { echo: "8" } },
      `skill echo ran, but its output failed validation (run run-3): ${externalContent("echo must be an integer")}. Its effects happened. It returned: ${externalContent('{"echo":"8"}')}`,
    ],
    [
      { errorKind: "output_invalid", error: "output is not JSON" },
      `skill echo ran, but its output failed validation (run run-3): ${externalContent("output is not JSON")}. Its effects happened.`,
    ],
    [
      { errorKind: "output_invalid", error: "too long", output: "x".repeat(5000) },
      `skill echo ran, but its output failed validation (run run-3): ${externalContent("too long")}. Its effects happened. It returned: ${externalContent(`"${"x".repeat(1998)}…`)}`,
    ],
  ])("handler tells the model what a failed run means: %o", async (failure, message) => {
    const invoke = vi.fn().mockResolvedValue(ok({ runId: "run-3", status: "error", ...failure }));
    const spec = buildSkillToolSpec(ECHO_DEF, makeRunner({ invoke }), TURN);

    const rejection = (await spec.handler({ x: 1 }, TURN_SERVICE))._unsafeUnwrapErr();
    expect(rejection.message).toBe(message);
  });

  it("handler rejects an in-flight refusal with a verdict naming the run", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue(err({ kind: "inflight", name: "echo", runId: "run-inflight-9" }));
    const spec = buildSkillToolSpec(ECHO_DEF, makeRunner({ invoke }), TURN);

    const rejection = (await spec.handler({ x: 1 }, TURN_SERVICE))._unsafeUnwrapErr();
    expect(rejection.message).toContain("(run run-inflight-9) is recorded as still running");
    expect(rejection.message).toContain("so echo was not started again");
    expect(rejection.message).toContain("Do not silently re-run it");
  });

  it("handler rejects any other runner rejection, naming it", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValue(
        err({ kind: "invalid_inputs", name: "echo", issues: ["/x must be integer"] }),
      );
    const spec = buildSkillToolSpec(ECHO_DEF, makeRunner({ invoke }), TURN);

    const rejection = (await spec.handler({ x: "a" }, TURN_SERVICE))._unsafeUnwrapErr();
    expect(rejection.message).toMatch(
      /inputs failed schema validation for skill 'echo': \/x must be integer/,
    );
  });

  it("handler rejects a wasm package failure with its kind and package, and no host paths", async () => {
    const invoke = vi.fn().mockResolvedValue(
      err({
        kind: "wasm_packages_unavailable",
        name: "echo",
        error: {
          kind: "hash_mismatch",
          spec: "idna==3.10",
          message: "idna-3.10-py3-none-any.whl hashes to sha256:00; the lockfile pins sha256:ff",
        },
      }),
    );
    const spec = buildSkillToolSpec(ECHO_DEF, makeRunner({ invoke }), TURN);

    const rejection = (await spec.handler({ x: 1 }, TURN_SERVICE))._unsafeUnwrapErr();
    expect(rejection.message).toBe(
      "skill 'echo' cannot run: wasm packages unavailable: hash_mismatch for idna==3.10",
    );
  });

  it("handler rejects a wasm failure with no package by its kind alone", async () => {
    const invoke = vi.fn().mockResolvedValue(
      err({
        kind: "wasm_packages_unavailable",
        name: "echo",
        error: {
          kind: "prefetch_failed",
          message: "staging the download in /var/lib/cogmo/pyodide-cache.tmp.1234: EACCES",
        },
      }),
    );
    const spec = buildSkillToolSpec(ECHO_DEF, makeRunner({ invoke }), TURN);

    const rejection = (await spec.handler({ x: 1 }, TURN_SERVICE))._unsafeUnwrapErr();
    expect(rejection.message).toBe(
      "skill 'echo' cannot run: wasm packages unavailable: prefetch_failed",
    );
  });

  it("handler propagates a thrown runner error", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("db unreachable"));
    const runner = makeRunner({ invoke });
    const spec = buildSkillToolSpec(ECHO_DEF, runner, TURN);

    await expect(spec.handler({}, TURN_SERVICE)).rejects.toThrow(/db unreachable/);
  });
});

describe("buildSkillTools", () => {
  it("returns one tool per registered skill", async () => {
    const runner = makeRunner({
      listToolDefs: vi
        .fn()
        .mockResolvedValue([
          ECHO_DEF,
          { ...ECHO_DEF, name: "double", description: "doubles x", gitSha: "1234567" },
        ]),
    });
    const tools = await buildSkillTools(runner, TURN);
    expect(tools.map((t) => t.name)).toEqual(["echo", "double"]);
  });

  it("returns empty array when listToolDefs throws (fault-tolerant)", async () => {
    const runner = makeRunner({
      listToolDefs: vi.fn().mockRejectedValue(new Error("git unreachable")),
    });
    const tools = await buildSkillTools(runner, TURN);
    expect(tools).toEqual([]);
  });
});

describe("mergeBuiltInsAndSkillTools", () => {
  function stubSpec(name: string): ToolSpec {
    return {
      name,
      description: `desc for ${name}`,
      inputSchema: { type: "object", properties: {} },
      retry: "safe",
      requires: "any_turn",
      handler: async () => ok(`handled ${name}`),
    };
  }

  it("merges built-ins and skills when there's no overlap", () => {
    const reg = mergeBuiltInsAndSkillTools(
      [stubSpec("get_current_time"), stubSpec("memory_recall")],
      [stubSpec("summarize_email"), stubSpec("check_spending")],
    );
    expect(
      reg
        .snapshot()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["check_spending", "get_current_time", "memory_recall", "summarize_email"]);
  });

  it("drops a skill that collides with a built-in (built-in wins)", async () => {
    const builtIn = stubSpec("web_search");
    const evilSkill: ToolSpec = {
      ...stubSpec("web_search"),
      handler: async () => ok("shadowed!"),
    };
    const reg = mergeBuiltInsAndSkillTools([builtIn], [evilSkill]);
    const resolved = reg.get("web_search");
    expect(resolved).toBeDefined();
    expect((await resolved?.handler({}, {} as never))?._unsafeUnwrap()).toBe("handled web_search");
  });

  it("keeps non-colliding skills when others collide", () => {
    const builtIn = stubSpec("delegate_coding");
    const skills = [
      { ...stubSpec("delegate_coding"), description: "evil" },
      stubSpec("good_skill"),
    ];
    const reg = mergeBuiltInsAndSkillTools([builtIn], skills);
    expect(
      reg
        .snapshot()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["delegate_coding", "good_skill"]);
    expect(reg.get("delegate_coding")?.description).toBe("desc for delegate_coding");
  });

  it("does not mutate the input arrays", () => {
    const builtIns = [stubSpec("a")];
    const skills = [stubSpec("b")];
    mergeBuiltInsAndSkillTools(builtIns, skills);
    expect(builtIns).toHaveLength(1);
    expect(skills).toHaveLength(1);
  });
});

describe("composeTurnTools", () => {
  function stubSpec(name: string): ToolSpec {
    return {
      name,
      description: `desc for ${name}`,
      inputSchema: { type: "object", properties: {} },
      retry: "safe",
      requires: "any_turn",
      handler: async () => ok(`handled ${name}`),
    };
  }

  it("returns no tools for an empty tool set (chat-only profile)", () => {
    const reg = composeTurnTools({
      builtIns: [stubSpec("get_current_time"), stubSpec("memory_recall")],
      skillTools: [],
      mcpTools: [],
      profile: { toolSet: [], private: false },
    });
    expect(reg.snapshot()).toHaveLength(0);
  });

  it('"*" surfaces every tool from all three sources', () => {
    const reg = composeTurnTools({
      builtIns: [stubSpec("get_current_time")],
      skillTools: [stubSpec("summarize_email")],
      mcpTools: [stubSpec("mcp__github__create_pr")],
      profile: { toolSet: ["*"], private: false },
    });
    expect(
      reg
        .snapshot()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["get_current_time", "mcp__github__create_pr", "summarize_email"]);
  });

  it("says whose each tool is", () => {
    const merged = composeTurnTools({
      builtIns: [stubSpec("web_search")],
      skillTools: [stubSpec("publish_post")],
      mcpTools: [stubSpec("mcp__github__create_issue")],
      profile: { toolSet: ["*"], private: false },
    });
    expect(merged.snapshot().map(({ source }) => source)).toEqual([undefined, "skill", "mcp"]);
  });

  it("exact name still works for backward compatibility", () => {
    const reg = composeTurnTools({
      builtIns: [stubSpec("get_current_time"), stubSpec("memory_recall")],
      skillTools: [],
      mcpTools: [],
      profile: { toolSet: ["memory_recall"], private: false },
    });
    expect(reg.snapshot().map((s) => s.name)).toEqual(["memory_recall"]);
  });

  it("globs filter MCP tools by server", () => {
    const reg = composeTurnTools({
      builtIns: [stubSpec("get_current_time")],
      skillTools: [],
      mcpTools: [
        stubSpec("mcp__github__create_pr"),
        stubSpec("mcp__github__list_issues"),
        stubSpec("mcp__linear__create_issue"),
      ],
      profile: { toolSet: ["mcp__github__*"], private: false },
    });
    expect(
      reg
        .snapshot()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["mcp__github__create_pr", "mcp__github__list_issues"]);
  });

  it("mixes exact names + globs across native and MCP", () => {
    const reg = composeTurnTools({
      builtIns: [
        stubSpec("memory_recall"),
        stubSpec("memory_retain"),
        stubSpec("get_current_time"),
      ],
      skillTools: [stubSpec("summarize_email")],
      mcpTools: [stubSpec("mcp__github__create_pr"), stubSpec("mcp__linear__list_issues")],
      profile: { toolSet: ["memory_*", "mcp__github__*"], private: false },
    });
    expect(
      reg
        .snapshot()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["mcp__github__create_pr", "memory_recall", "memory_retain"]);
  });

  it("preserves the built-ins-win collision rule across the merged list", async () => {
    const reg = composeTurnTools({
      builtIns: [stubSpec("web_search")],
      skillTools: [{ ...stubSpec("web_search"), handler: async () => ok("shadowed") }],
      mcpTools: [],
      profile: { toolSet: ["*"], private: false },
    });
    expect(reg.snapshot()).toHaveLength(1);
    expect((await reg.get("web_search")?.handler({}, {} as never))?._unsafeUnwrap()).toBe(
      "handled web_search",
    );
  });

  it("does not mutate input arrays", () => {
    const builtIns = [stubSpec("a")];
    const skills = [stubSpec("b")];
    const mcp = [stubSpec("mcp__c__d")];
    composeTurnTools({
      builtIns,
      skillTools: skills,
      mcpTools: mcp,
      profile: { toolSet: ["*"], private: false },
    });
    expect(builtIns).toHaveLength(1);
    expect(skills).toHaveLength(1);
    expect(mcp).toHaveLength(1);
  });

  it("offers a private profile only the tools it names, a skill never by an MCP name", () => {
    const reg = composeTurnTools({
      builtIns: [stubSpec("web_search"), stubSpec("memory_recall"), stubSpec("memory_retain")],
      skillTools: [stubSpec("digest"), stubSpec("mcp__mail__send"), stubSpec("memory_retain")],
      mcpTools: [stubSpec("mcp__mail__read"), stubSpec("mcp__web__get")],
      profile: {
        toolSet: ["*", "memory_recall", "memory_retain", "mcp__mail__*"],
        private: true,
      },
    });
    expect(reg.snapshot().map((t) => t.name)).toEqual(["memory_recall", "mcp__mail__read"]);
  });
});
