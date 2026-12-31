import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../test/repo-root.js";
import {
  CheckReplySchema,
  CtxCallSchema,
  CtxResultSchema,
  EGRESS_BRIDGE_PORT,
  fromTaskResult,
  TaskInvokeSchema,
  TaskResultSchema,
  WorkerMessageSchema,
} from "./protocol.js";

const RUN = { id: "run-1", key: "skill-tool:call-1" };

describe("EGRESS_BRIDGE_PORT", () => {
  it("is the port the image's bridge listens on", () => {
    const bridge = readFileSync(
      join(repoRoot(), "packages/skills-runtime/src/cogmo_skills_runtime/bridge.py"),
      "utf8",
    );
    expect(bridge.match(/^EGRESS_BRIDGE_PORT = (\d+)$/m)?.[1]).toBe(String(EGRESS_BRIDGE_PORT));
  });
});

describe("TaskInvokeSchema", () => {
  it("accepts a canonical task_invoke", () => {
    expect(
      TaskInvokeSchema.parse({
        type: "task_invoke",
        run: RUN,
        id: "task-1",
        skill: "echo",
        inputs: { x: 1 },
      }),
    ).toMatchObject({ type: "task_invoke", id: "task-1" });
  });

  it("accepts arbitrary unknown inputs", () => {
    const r = TaskInvokeSchema.parse({
      type: "task_invoke",
      run: RUN,
      id: "t",
      skill: "s",
      inputs: null,
    });
    expect(r.inputs).toBeNull();
  });

  it("rejects wrong type literal", () => {
    expect(() =>
      TaskInvokeSchema.parse({
        type: "TaskInvoke",
        id: "t",
        skill: "s",
        inputs: {},
      }),
    ).toThrow();
  });

  it("rejects missing id", () => {
    expect(() => TaskInvokeSchema.parse({ type: "task_invoke", skill: "s", inputs: {} })).toThrow();
  });

  it("rejects empty id", () => {
    expect(() =>
      TaskInvokeSchema.parse({
        type: "task_invoke",
        run: RUN,
        id: "",
        skill: "s",
        inputs: {},
      }),
    ).toThrow();
  });

  it("rejects non-string id", () => {
    expect(() =>
      TaskInvokeSchema.parse({
        type: "task_invoke",
        run: RUN,
        id: 42,
        skill: "s",
        inputs: {},
      }),
    ).toThrow();
  });

  it.each([
    ["no run", {}],
    ["a run with no key", { run: { id: "run-1" } }],
    ["a run with an empty key", { run: { id: "run-1", key: "" } }],
    ["a run with an empty id", { run: { id: "", key: "key-1" } }],
  ])("rejects a task_invoke with %s", (_label, run) => {
    expect(() =>
      TaskInvokeSchema.parse({ type: "task_invoke", id: "t", skill: "s", inputs: {}, ...run }),
    ).toThrow();
  });

  it("rejects missing skill", () => {
    expect(() => TaskInvokeSchema.parse({ type: "task_invoke", id: "t", inputs: {} })).toThrow();
  });

  it("accepts an absent lockfileHash (skill has no declared dependencies)", () => {
    const r = TaskInvokeSchema.parse({
      type: "task_invoke",
      run: RUN,
      id: "t",
      skill: "s",
      inputs: {},
    });
    expect(r.lockfileHash).toBeUndefined();
  });

  it("accepts a sha256-hex lockfileHash", () => {
    const sha256 = "a".repeat(64);
    const r = TaskInvokeSchema.parse({
      type: "task_invoke",
      run: RUN,
      id: "t",
      skill: "s",
      inputs: {},
      lockfileHash: sha256,
    });
    expect(r.lockfileHash).toBe(sha256);
  });

  it("rejects a non-sha256 lockfileHash (wrong length / case / non-hex)", () => {
    for (const bad of ["abc123", "A".repeat(64), "g".repeat(64), "a".repeat(63)]) {
      expect(() =>
        TaskInvokeSchema.parse({
          type: "task_invoke",
          run: RUN,
          id: "t",
          skill: "s",
          inputs: {},
          lockfileHash: bad,
        }),
      ).toThrow(/sha256/);
    }
  });
});

describe("TaskResultSchema (discriminated)", () => {
  it("ok:true requires output", () => {
    expect(
      TaskResultSchema.parse({
        type: "task_result",
        id: "t",
        ok: true,
        output: { v: 1 },
      }),
    ).toMatchObject({ ok: true, output: { v: 1 } });
  });

  it("ok:true accepts null output", () => {
    expect(
      TaskResultSchema.parse({ type: "task_result", id: "t", ok: true, output: null }),
    ).toMatchObject({ ok: true, output: null });
  });

  it("ok:false requires error string and a run error kind", () => {
    expect(
      TaskResultSchema.parse({
        type: "task_result",
        id: "t",
        ok: false,
        errorKind: "skill_raised",
        error: "boom",
      }),
    ).toMatchObject({ ok: false, errorKind: "skill_raised", error: "boom" });
    expect(() =>
      TaskResultSchema.parse({ type: "task_result", id: "t", ok: false, error: "boom" }),
    ).toThrow();
  });

  it.each(["input_invalid", "output_invalid", "skill_failed", "skill_retryable"])(
    "ok:false accepts the %s a worker reports for a failure the run holds as a value",
    (errorKind) => {
      expect(
        TaskResultSchema.parse({ type: "task_result", id: "t", ok: false, errorKind, error: "x" }),
      ).toMatchObject({ errorKind });
    },
  );

  it("keeps the output of an output_invalid, and of no other kind", () => {
    const frame = {
      type: "task_result",
      id: "t",
      ok: false,
      error: "x",
      output: { n: 1 },
    } as const;
    expect(
      fromTaskResult(TaskResultSchema.parse({ ...frame, errorKind: "output_invalid" })),
    ).toEqual({ ok: false, errorKind: "output_invalid", error: "x", output: { n: 1 } });
    expect(fromTaskResult(TaskResultSchema.parse({ ...frame, errorKind: "skill_raised" }))).toEqual(
      {
        ok: false,
        errorKind: "skill_raised",
        error: "x",
      },
    );
  });

  it("ok:false rejects a kind no worker reports", () => {
    expect(() =>
      TaskResultSchema.parse({
        type: "task_result",
        id: "t",
        ok: false,
        errorKind: "result_lost",
        error: "boom",
      }),
    ).toThrow();
  });

  it("ok:false rejects non-string error", () => {
    expect(() =>
      TaskResultSchema.parse({
        type: "task_result",
        id: "t",
        ok: false,
        error: 42,
      }),
    ).toThrow();
  });

  it("ok:true with error field falls through (extra fields ignored on success branch)", () => {
    // Documented behavior — Zod doesn't strict-mode by default, extras are dropped.
    const r = TaskResultSchema.parse({
      type: "task_result",
      id: "t",
      ok: true,
      output: 1,
      error: "ignored",
    });
    expect(r).toMatchObject({ ok: true, output: 1 });
  });

  it("rejects missing ok", () => {
    expect(() => TaskResultSchema.parse({ type: "task_result", id: "t", output: 1 })).toThrow();
  });

  it("accepts task_result with rusage on the ok variant", () => {
    const r = TaskResultSchema.parse({
      type: "task_result",
      id: "t",
      ok: true,
      output: 42,
      rusage: { peakMemoryBytes: 2_097_152 },
    });
    expect(r).toMatchObject({ ok: true, rusage: { peakMemoryBytes: 2_097_152 } });
  });

  it("accepts task_result with rusage on the err variant", () => {
    const r = TaskResultSchema.parse({
      type: "task_result",
      id: "t",
      ok: false,
      errorKind: "memory_exceeded",
      error: "boom",
      rusage: { peakMemoryBytes: 1024 },
    });
    expect(r).toMatchObject({ ok: false, rusage: { peakMemoryBytes: 1024 } });
  });

  it("accepts task_result without rusage (synthesised supervisor results)", () => {
    // Supervisor timeouts / SIGKILL paths synthesise the task_result
    // without the child's rusage — the field is optional by design.
    const r = TaskResultSchema.parse({
      type: "task_result",
      id: "t",
      ok: false,
      errorKind: "wall_clock_exceeded",
      error: "wall_clock_exceeded",
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { rusage?: unknown }).rusage).toBeUndefined();
  });

  it("rejects negative peakMemoryBytes inside rusage", () => {
    expect(() =>
      TaskResultSchema.parse({
        type: "task_result",
        id: "t",
        ok: true,
        output: null,
        rusage: { peakMemoryBytes: -1 },
      }),
    ).toThrow();
  });
});

describe("CtxCallSchema", () => {
  it("accepts canonical ctx_call", () => {
    const r = CtxCallSchema.parse({
      type: "ctx_call",
      taskId: "t",
      id: "ctx-1",
      method: "secrets.get",
      args: { name: "foo" },
    });
    expect(r.method).toBe("secrets.get");
  });

  it("rejects empty method", () => {
    expect(() =>
      CtxCallSchema.parse({ type: "ctx_call", taskId: "t", id: "c", method: "", args: {} }),
    ).toThrow();
  });

  it("rejects a ctx_call that names no task", () => {
    expect(() =>
      CtxCallSchema.parse({ type: "ctx_call", id: "c", method: "now", args: {} }),
    ).toThrow();
  });

  it("accepts unknown args (validation done by ctx-handler, not protocol)", () => {
    expect(() =>
      CtxCallSchema.parse({
        type: "ctx_call",
        taskId: "t",
        id: "c",
        method: "now",
        args: undefined,
      }),
    ).not.toThrow();
  });
});

describe("CtxResultSchema (discriminated)", () => {
  it("ok:true requires value", () => {
    const r = CtxResultSchema.parse({
      type: "ctx_result",
      taskId: "t",
      id: "c",
      ok: true,
      value: "secret-value",
    });
    expect(r).toMatchObject({ ok: true, value: "secret-value" });
  });

  it("ok:false requires errorKind AND message", () => {
    const r = CtxResultSchema.parse({
      type: "ctx_result",
      taskId: "t",
      id: "c",
      ok: false,
      errorKind: "not_in_allowlist",
      message: "missing declaration",
    });
    expect(r).toMatchObject({ ok: false, errorKind: "not_in_allowlist" });
  });

  it("rejects a ctx_result that names no task", () => {
    expect(() =>
      CtxResultSchema.parse({ type: "ctx_result", id: "c", ok: true, value: 1 }),
    ).toThrow();
  });

  it("ok:false rejects missing errorKind", () => {
    expect(() =>
      CtxResultSchema.parse({
        type: "ctx_result",
        taskId: "t",
        id: "c",
        ok: false,
        message: "x",
      }),
    ).toThrow();
  });

  it("ok:false rejects missing message", () => {
    expect(() =>
      CtxResultSchema.parse({
        type: "ctx_result",
        taskId: "t",
        id: "c",
        ok: false,
        errorKind: "x",
      }),
    ).toThrow();
  });

  it("ok:false rejects empty errorKind", () => {
    expect(() =>
      CtxResultSchema.parse({
        type: "ctx_result",
        taskId: "t",
        id: "c",
        ok: false,
        errorKind: "",
        message: "x",
      }),
    ).toThrow();
  });
});

describe("WorkerMessageSchema (discriminated union)", () => {
  it.each([
    {
      name: "supervisor_ready",
      msg: { type: "supervisor_ready", protocolVersion: 3 },
    },
    {
      name: "ready",
      msg: { type: "ready" },
    },
    {
      name: "fatal",
      msg: { type: "fatal", error: "micropip failed" },
    },
    {
      name: "task_result ok",
      msg: { type: "task_result", id: "t", ok: true, output: 1 },
    },
    {
      name: "task_result err",
      msg: { type: "task_result", id: "t", ok: false, errorKind: "load_failed", error: "x" },
    },
    {
      name: "ctx_call",
      msg: { type: "ctx_call", taskId: "t", id: "c", method: "now", args: {} },
    },
    {
      name: "task_exited",
      msg: { type: "task_exited", id: "t" },
    },
  ])("accepts $name", ({ msg }) => {
    expect(() => WorkerMessageSchema.parse(msg)).not.toThrow();
  });

  it.each([
    {
      name: "task_invoke",
      msg: { type: "task_invoke", id: "t", skill: "s", inputs: {} },
    },
    {
      name: "ctx_result",
      msg: { type: "ctx_result", taskId: "t", id: "c", ok: true, value: 1 },
    },
  ])("rejects $name, which only the host sends", ({ msg }) => {
    expect(() => WorkerMessageSchema.parse(msg)).toThrow();
  });

  it.each([null, undefined, 42, "string", [], { type: "garbage" }, {}, { type: "ctx_call" }])(
    "rejects garbage input %#",
    (input) => {
      expect(() => WorkerMessageSchema.parse(input)).toThrow();
    },
  );

  it("rejects unknown type literal", () => {
    expect(() => WorkerMessageSchema.parse({ type: "task_started", id: "t" })).toThrow();
  });
});

describe("CheckReplySchema", () => {
  const reply = (line: number | null, column: number | null) => ({
    type: "check_findings",
    findings: [{ id: "syntax", file: "skill.py", line, column, message: "invalid syntax" }],
    suppressions: [],
    toolchainVersion: "2.18.0",
  });

  it.each([
    [3, 7],
    [3, null],
    [null, null],
  ])("accepts a finding at line %s, column %s", (line, column) => {
    expect(CheckReplySchema.safeParse(reply(line, column)).success).toBe(true);
  });

  it("refuses a finding with a column but no line", () => {
    expect(CheckReplySchema.safeParse(reply(null, 7)).success).toBe(false);
  });
});
