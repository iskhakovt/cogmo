/**
 * Agent-tool tests for schedule_task / list_tasks / remove_task.
 *
 * Mocks `service.scheduling` (the SchedulingService) — the underlying
 * service is tested separately in `scheduling-service.test.ts`. These
 * tests focus on:
 *   1. Zod schema parsing (each tool rejects malformed input loudly)
 *   2. Service dispatch (each tool calls the right method with the right shape)
 *   3. Result formatting (errors reject with helpful LLM-readable text;
 *      success returns a structured summary)
 *   4. Service-absent path (tools reject instead of crashing)
 */

import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { toolCallContext } from "../../test/factories.js";
import type { Service } from "../service.js";
import type {
  ScheduledTaskSummary,
  SchedulingError,
  SchedulingService,
} from "./scheduling-service.js";
import { listTasks, removeTask, scheduleTask } from "./tools.js";

/**
 * Hand-built Service stub with `scheduling` populated. Per AGENTS.md →
 * Testing, optional sub-namespaces are spread conditionally rather
 * than assigned to a `mock<Service>()` Proxy — `mock<Service>()`
 * auto-mocks every field on access (including the optional ones),
 * which makes the absent-sub-namespace path untestable. Pair with
 * `buildServiceWithoutScheduling()` for the graceful-error branch.
 */
function buildService(overrides?: Partial<SchedulingService>): Service {
  const scheduling = mock<SchedulingService>();
  if (overrides) Object.assign(scheduling, overrides);
  return {
    memory: mock<Service["memory"]>(),
    files: mock<Service["files"]>(),
    coreMemory: mock<Service["coreMemory"]>(),
    scheduling,
  };
}

/** Service stub WITHOUT the `scheduling` namespace — drives the
 * graceful-error branch in each tool. */
function buildServiceWithoutScheduling(): Service {
  return {
    memory: mock<Service["memory"]>(),
    files: mock<Service["files"]>(),
    coreMemory: mock<Service["coreMemory"]>(),
  };
}

describe("scheduleTask tool", () => {
  it("dispatches recurring create to service.scheduling.create", async () => {
    const create = vi
      .fn()
      .mockResolvedValue(ok({ id: "task-1", nextRunAt: new Date("2026-06-01T09:00:00Z") }));
    const service = buildService({ create });

    const result = (
      await scheduleTask.handler(
        {
          schedule: { kind: "recurring", cron: "0 9 * * *" },
          prompt: "morning briefing",
        },
        service,
      )
    )._unsafeUnwrap();

    expect(create).toHaveBeenCalledWith({
      kind: "recurring",
      cron: "0 9 * * *",
      prompt: "morning briefing",
    });
    expect(result).toContain("Scheduled task task-1");
    expect(result).toContain("2026-06-01T09:00:00.000Z");
  });

  it("forwards the call context's idempotency key, and omits it when absent", async () => {
    // A duplicate schedule fires on every tick from then on, so this is the
    // durable tool whose crash window matters most.
    const create = vi
      .fn()
      .mockResolvedValue(ok({ id: "task-1", nextRunAt: new Date("2026-06-01T09:00:00Z") }));
    const args = {
      schedule: { kind: "recurring" as const, cron: "0 9 * * *" },
      prompt: "morning briefing",
    };

    await scheduleTask.handler(
      args,
      buildService({ create }),
      toolCallContext("inbound-42:deadbeefdeadbeef"),
    );
    expect(create).toHaveBeenLastCalledWith(
      expect.anything(),
      "schedule_task:inbound-42:deadbeefdeadbeef",
    );

    // No context (CLI, wizard): the service sees a one-argument
    // call, so an unkeyed row is inserted.
    await scheduleTask.handler(args, buildService({ create }));
    expect(create).toHaveBeenLastCalledWith(expect.anything());
  });

  it("schedules nothing once the call's signal has aborted", async () => {
    const create = vi.fn();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await expect(
      scheduleTask.handler(
        { schedule: { kind: "recurring", cron: "0 9 * * *" }, prompt: "morning briefing" },
        buildService({ create }),
        toolCallContext("k", { signal: controller.signal }),
      ),
    ).rejects.toThrow("cancelled");
    expect(create).not.toHaveBeenCalled();
  });

  it("dispatches one-off create with runAt + threading optional fields", async () => {
    const create = vi
      .fn()
      .mockResolvedValue(ok({ id: "task-2", nextRunAt: new Date("2026-06-01T15:00:00Z") }));
    const service = buildService({ create });

    await scheduleTask.handler(
      {
        schedule: { kind: "one_off", runAt: "2026-06-01T15:00:00Z" },
        prompt: "remind me",
        timezone: "Europe/London",
      },
      service,
    );

    expect(create).toHaveBeenCalledWith({
      kind: "one_off",
      runAt: "2026-06-01T15:00:00Z",
      prompt: "remind me",
      timezone: "Europe/London",
    });
  });

  it.each([
    { kind: "next_occurrence" as const },
    { kind: "grace" as const, seconds: 600 },
    { kind: "none" as const },
  ])("threads a recurring $kind lateness through to the service", async (lateness) => {
    const create = vi.fn().mockResolvedValue(ok({ id: "task-3", nextRunAt: new Date() }));

    await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *", lateness }, prompt: "x" },
      buildService({ create }),
    );

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ lateness }));
  });

  it("threads a one-off's grace through to the service", async () => {
    const create = vi.fn().mockResolvedValue(ok({ id: "task-4", nextRunAt: new Date() }));
    const lateness = { kind: "grace" as const, seconds: 1800 };

    await scheduleTask.handler(
      { schedule: { kind: "one_off", runAt: "2099-01-01T00:00:00Z", lateness }, prompt: "x" },
      buildService({ create }),
    );

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ lateness }));
  });

  it("omits optional fields from the service call when not provided (no undefined props)", async () => {
    const create = vi.fn().mockResolvedValue(ok({ id: "t", nextRunAt: new Date() }));
    const service = buildService({ create });

    await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *" }, prompt: "x" },
      service,
    );

    const [args] = create.mock.calls[0] ?? [];
    expect(args).not.toHaveProperty("timezone");
    expect(args).not.toHaveProperty("lateness");
  });

  // --- Error rendering: each SchedulingError kind rejects with helpful LLM-readable text ---

  it.each<[string, SchedulingError, RegExp]>([
    [
      "malformed cron",
      { kind: "validation", cause: { kind: "malformed", message: "bad" } },
      /cron expression is malformed: bad/,
    ],
    [
      "unsupported field count",
      { kind: "validation", cause: { kind: "unsupported_field_count", got: 6, expected: 5 } },
      /6 field\(s\), expected 5/,
    ],
    [
      "invalid timezone",
      { kind: "validation", cause: { kind: "invalid_timezone", timezone: "Atlantis" } },
      /timezone 'Atlantis' is not recognised/,
    ],
    [
      "interval too short",
      {
        kind: "validation",
        cause: { kind: "interval_too_short", periodSeconds: 30, minSeconds: 60 },
      },
      /fires every 30s.*minimum allowed interval is 60s/,
    ],
    [
      "no future occurrence",
      { kind: "validation", cause: { kind: "no_next_occurrence" } },
      /no future occurrence/,
    ],
    [
      "invalid runAt",
      { kind: "invalid_run_at", runAt: "nope", message: "not parseable" },
      /invalid runAt 'nope'.*not parseable/,
    ],
    [
      "grace out of range",
      { kind: "invalid_grace", seconds: 10, minSeconds: 300, maxSeconds: 31_536_000 },
      /grace of 10s is out of range.*from 300 to 31536000/,
    ],
    [
      "task cap exceeded",
      { kind: "task_cap_exceeded", limit: 200, current: 200 },
      /scheduled-task cap \(200\/200\).*counts every profile.*`remove_task`.*\/schedules/,
    ],
  ])("formats SchedulingError kind=%s", async (_label, error, pattern) => {
    const service = buildService({ create: vi.fn().mockResolvedValue(err(error)) });
    const result = await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *" }, prompt: "x" },
      service,
    );
    expect(result._unsafeUnwrapErr().message).toMatch(pattern);
  });

  it("rejects when service.scheduling is absent", async () => {
    const result = await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *" }, prompt: "x" },
      buildServiceWithoutScheduling(),
    );
    expect(result._unsafeUnwrapErr().message).toBe(
      "Scheduling is not available in this conversation.",
    );
  });
});

describe("listTasks tool", () => {
  function mkTask(overrides: Partial<ScheduledTaskSummary>): ScheduledTaskSummary {
    return {
      id: "task-x",
      kind: "recurring",
      cron: "0 9 * * *",
      prompt: "x",
      timezone: "UTC",
      nextRunAt: new Date("2026-06-01T09:00:00Z"),
      lastRunAt: null,
      enabled: true,
      ...overrides,
    };
  }

  it("says this profile sees none when the list is empty", async () => {
    const service = buildService({ list: vi.fn().mockResolvedValue([]) });
    expect((await listTasks.handler({}, service))._unsafeUnwrap()).toContain(
      "No scheduled tasks this profile can see.",
    );
  });

  it("renders one task as a numbered line with id, schedule, prompt, next, state", async () => {
    const service = buildService({
      list: vi.fn().mockResolvedValue([
        mkTask({
          id: "task-1",
          kind: "recurring",
          cron: "0 9 * * *",
          timezone: "Europe/London",
          prompt: "morning briefing",
        }),
      ]),
    });

    const result = (await listTasks.handler({}, service))._unsafeUnwrap();
    expect(result).toContain("This profile can see 1 scheduled task:");
    expect(result).toContain("[task-1]");
    expect(result).toContain("cron '0 9 * * *' (Europe/London)");
    expect(result).toContain("morning briefing");
    expect(result).toContain("2026-06-01T09:00:00.000Z");
    expect(result).toContain("(enabled)");
  });

  it("renders multiple tasks pluralised", async () => {
    const service = buildService({
      list: vi
        .fn()
        .mockResolvedValue([mkTask({ id: "a" }), mkTask({ id: "b" }), mkTask({ id: "c" })]),
    });
    expect((await listTasks.handler({}, service))._unsafeUnwrap()).toContain(
      "This profile can see 3 scheduled tasks:",
    );
  });

  it("marks disabled rows clearly", async () => {
    const service = buildService({
      list: vi.fn().mockResolvedValue([mkTask({ enabled: false })]),
    });
    expect((await listTasks.handler({}, service))._unsafeUnwrap()).toContain("(disabled)");
  });

  it("describes one-off tasks differently (no cron, just tz)", async () => {
    const service = buildService({
      list: vi.fn().mockResolvedValue([mkTask({ kind: "one_off", cron: null, timezone: "UTC" })]),
    });
    expect((await listTasks.handler({}, service))._unsafeUnwrap()).toContain("one-off (UTC)");
  });

  it("truncates long prompts at 80 chars to keep the listing scannable", async () => {
    const longPrompt = "a".repeat(200);
    const service = buildService({
      list: vi.fn().mockResolvedValue([mkTask({ prompt: longPrompt })]),
    });
    const result = (await listTasks.handler({}, service))._unsafeUnwrap();
    // 77 chars of original + "..." = 80
    expect(result).toContain(`${"a".repeat(77)}...`);
    // The full 200-char version is NOT in the output.
    expect(result).not.toContain("a".repeat(81));
  });

  it("rejects when service.scheduling is absent", async () => {
    expect(
      (await listTasks.handler({}, buildServiceWithoutScheduling()))._unsafeUnwrapErr().message,
    ).toBe("Scheduling is not available in this conversation.");
  });
});

describe("removeTask tool", () => {
  // The tool schema enforces `.uuid()` on `id`, so test inputs must
  // be UUID-shaped. Pinned constants keep the tests readable.
  const VALID_ID_A = "019e2900-0000-7000-8000-000000000001";
  const VALID_ID_MISSING = "019e2900-0000-7000-8000-000000000002";

  it("dispatches to service.scheduling.remove and reports success", async () => {
    const remove = vi.fn().mockResolvedValue(ok(undefined));
    const service = buildService({ remove });

    const result = (await removeTask.handler({ id: VALID_ID_A }, service))._unsafeUnwrap();

    expect(remove).toHaveBeenCalledWith(VALID_ID_A);
    expect(result).toBe(`Removed task ${VALID_ID_A}.`);
  });

  it("rejects not_found cleanly", async () => {
    const service = buildService({
      remove: vi.fn().mockResolvedValue(err({ kind: "not_found", id: VALID_ID_MISSING })),
    });
    const result = await removeTask.handler({ id: VALID_ID_MISSING }, service);
    expect(result._unsafeUnwrapErr().message).toBe(
      `no scheduled task with id '${VALID_ID_MISSING}' that this profile can see. Your user manages every profile's with /schedules.`,
    );
  });

  it("rejects when service.scheduling is absent", async () => {
    const result = await removeTask.handler(
      { id: "00000000-0000-7000-8000-000000000001" },
      buildServiceWithoutScheduling(),
    );
    expect(result._unsafeUnwrapErr().message).toBe(
      "Scheduling is not available in this conversation.",
    );
  });
});

describe("Tool schemas reject malformed input", () => {
  // The defineTool wrapper runs schema.parse on raw input before
  // invoking the handler and rejects the call on a Zod failure — these
  // tests prove the gate fires and the service is never reached.
  // `ToolSpec.handler` is typed as `(input: Record<string, unknown>, ...)`
  // so structurally-bad inputs are type-valid; the rejection is a
  // pure runtime contract from Zod. No casts needed.

  it("scheduleTask: rejects schedule.kind outside the union", async () => {
    const create = vi.fn();
    const result = await scheduleTask.handler(
      { schedule: { kind: "weekly" }, prompt: "x" },
      buildService({ create }),
    );
    expect(result._unsafeUnwrapErr().message).toContain("schedule");
    expect(create).not.toHaveBeenCalled();
  });

  it("scheduleTask: rejects when prompt is missing", async () => {
    const create = vi.fn();
    const result = await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *" } },
      buildService({ create }),
    );
    expect(result._unsafeUnwrapErr().message).toContain("prompt");
    expect(create).not.toHaveBeenCalled();
  });

  it("scheduleTask: rejects when prompt exceeds the max length", async () => {
    // Regression guard for the new `prompt.max(MAX_PROMPT_LENGTH)` cap
    // — a multi-KB prompt would balloon every fire as it's replayed
    // verbatim into the agent loop.
    const create = vi.fn();
    const tooLong = "a".repeat(5000);
    const result = await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *" }, prompt: tooLong },
      buildService({ create }),
    );
    expect(result._unsafeUnwrapErr().message).toContain("prompt");
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "recurring", cron: "0 9 * * *", catchupMissed: true },
    { kind: "recurring", cron: "0 9 * * *", catchupMissed: false },
    { kind: "one_off", runAt: "2099-01-01T00:00:00Z", catchupMissed: true },
  ])("scheduleTask: refuses catchupMissed on a $kind schedule", async (schedule) => {
    const create = vi.fn();
    const result = await scheduleTask.handler({ schedule, prompt: "x" }, buildService({ create }));
    const { message } = result._unsafeUnwrapErr();
    expect(message).toContain("catchupMissed");
    expect(message).toContain("lateness");
    expect(create).not.toHaveBeenCalled();
  });

  it("scheduleTask: refuses a top-level catchupMissed, pointing at lateness", async () => {
    const create = vi.fn().mockResolvedValue(ok({ id: "task-5", nextRunAt: new Date() }));
    const result = await scheduleTask.handler(
      { schedule: { kind: "recurring", cron: "0 9 * * *" }, prompt: "x", catchupMissed: true },
      buildService({ create }),
    );
    const { message } = result._unsafeUnwrapErr();
    expect(message).toContain("catchupMissed");
    expect(message).toContain("lateness");
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a next_occurrence lateness on a one-off",
      { kind: "one_off", runAt: "2099-01-01T00:00:00Z", lateness: { kind: "next_occurrence" } },
    ],
    [
      "a grace under five minutes",
      { kind: "recurring", cron: "0 9 * * *", lateness: { kind: "grace", seconds: 299 } },
    ],
    [
      "a grace over a year",
      { kind: "recurring", cron: "0 9 * * *", lateness: { kind: "grace", seconds: 31_536_001 } },
    ],
    [
      "a grace in fractional seconds",
      {
        kind: "one_off",
        runAt: "2099-01-01T00:00:00Z",
        lateness: { kind: "grace", seconds: 600.5 },
      },
    ],
    [
      "a grace with no seconds",
      { kind: "recurring", cron: "0 9 * * *", lateness: { kind: "grace" } },
    ],
  ])("scheduleTask: refuses %s", async (_label, schedule) => {
    const create = vi.fn();
    const result = await scheduleTask.handler({ schedule, prompt: "x" }, buildService({ create }));
    expect(result.isErr()).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it("removeTask: rejects when id is missing", async () => {
    const remove = vi.fn();
    const result = await removeTask.handler({}, buildService({ remove }));
    expect(result._unsafeUnwrapErr().message).toContain("id");
    expect(remove).not.toHaveBeenCalled();
  });

  it("removeTask: rejects when id is not a UUID", async () => {
    // Regression guard: a non-UUID id at the tool boundary would
    // otherwise reach `getScheduledTask`'s WHERE-on-uuid-column query
    // and raise PG 22P02, escaping the Result envelope.
    const remove = vi.fn();
    const result = await removeTask.handler({ id: "not-a-uuid" }, buildService({ remove }));
    expect(result._unsafeUnwrapErr().message).toMatch(/uuid/i);
    expect(remove).not.toHaveBeenCalled();
  });
});
