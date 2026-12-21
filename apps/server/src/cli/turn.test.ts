import {
  type WorkflowClient,
  type WorkflowHandle,
  WorkflowUpdateRPCTimeoutOrCancelledError,
} from "@temporalio/client";
import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AgentStore } from "../agent/store/index.js";
import type { Turn } from "../agent/store/turns.js";
import {
  type DeadlineTimer,
  PHASE_RETRIES,
  type TurnControlPort,
  type TurnControlSent,
  temporalTurnControl,
} from "../agent/turn/send-turn-control.js";
import { OwedEventSchema } from "../temporal/owed/events.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { captureIo, fakeRunInTx, manualTimer, turnFixture } from "../test/factories.js";
import { type CliIo, type LoadDeps, runCli } from "./run.js";
import { type TurnCliDeps, type TurnControlCliDeps, turnCli } from "./turn.js";

const CONVERSATION_ID = "019d0000-0000-7000-8000-0000000000c1";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function deps() {
  const agentStore =
    mock<Pick<AgentStore, "getConversation" | "listPendingInbound" | "findHeldTurn">>();
  agentStore.getConversation.mockResolvedValue({
    id: CONVERSATION_ID,
    userId: "u-1",
    profileId: "p-1",
    isPrivate: false,
    cooldownState: null,
    voiceMode: null,
  });
  agentStore.listPendingInbound.mockResolvedValue([
    { id: "in-1", source: "user" },
    { id: "in-2", source: "user" },
  ]);
  const owedEventStore = mock<Pick<OwedEventStore, "record">>();
  owedEventStore.record.mockImplementation(async (_tx, events) =>
    events.map((event) => ({
      kind: "owed" as const,
      row: {
        id: "row-1",
        eventId: event.id,
        event: OwedEventSchema.parse({ name: event.name, data: event.data }),
      },
    })),
  );
  return { runInTx: fakeRunInTx, agentStore, owedEventStore };
}

/** The CLI's clock. */
const NOW = new Date("2026-12-21T12:00:00.000Z");

/** A timer at `NOW` whose deadline never fires within a test. */
const IDLE: DeadlineTimer = { now: () => NOW.getTime(), sleep: () => new Promise(() => undefined) };

/** A control port answering each send in turn with `sent`, and a phase retry that doesn't wait. */
function controlDeps(...sent: ReadonlyArray<TurnControlSent>) {
  const port = mock<TurnControlPort>();
  for (const each of sent) port.send.mockResolvedValueOnce(ok(each));
  const control: TurnControlCliDeps = {
    withTurnControl: (use) => use(port),
    phaseRetry: { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) },
    timer: IDLE,
  };
  const withTurnControl = vi.spyOn(control, "withTurnControl");
  return { port, withTurnControl, control };
}

function run(
  argv: readonly string[],
  d: TurnCliDeps,
  io: CliIo,
  control: TurnControlCliDeps,
): Promise<number> {
  return runCli(
    turnCli(
      io,
      async () => d,
      async () => control,
    ),
    argv,
    io,
  );
}

function recordedIds(d: ReturnType<typeof deps>): string[] {
  return d.owedEventStore.record.mock.calls.flatMap(([, events]) => events.map((e) => e.id));
}

describe("turnCli", () => {
  it.each([
    [[], /^turn/],
    [["--help"], /^turn/],
    [["wake", "--help"], /^turn wake/],
    [["resume", "--help"], /^turn resume/],
    [["abandon", "--help"], /^turn abandon/],
  ])("prints help for %j on stdout, exits 0, and loads nothing", async (argv, heading) => {
    const loadDeps = vi.fn<LoadDeps<TurnCliDeps>>(async () => deps());
    const loadControl = vi.fn<LoadDeps<TurnControlCliDeps>>(async () => controlDeps().control);
    const { io, out, err } = captureIo();

    expect(await runCli(turnCli(io, loadDeps, loadControl), argv, io)).toBe(0);
    expect(out.join("\n")).toMatch(heading);
    expect(err).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
    expect(loadControl).not.toHaveBeenCalled();
  });

  it.each([
    [["frobnicate"], /Not a valid subcommand name/],
    [["wake"], /No value provided for conversation-id/],
    [["wake", ""], /argument 2 is empty/],
    [["wake", "not-a-uuid"], /expected a lowercase UUID/],
    [["wake", CONVERSATION_ID, "extra"], /Unknown arguments/],
    [["resume"], /No value provided for conversation-id/],
    [["abandon", "not-a-uuid"], /expected a lowercase UUID/],
  ])("rejects %j with exit 2 before loading anything", async (argv, message) => {
    const loadDeps = vi.fn<LoadDeps<TurnCliDeps>>(async () => deps());
    const loadControl = vi.fn<LoadDeps<TurnControlCliDeps>>(async () => controlDeps().control);
    const { io, out, err } = captureIo();

    expect(await runCli(turnCli(io, loadDeps, loadControl), argv, io)).toBe(2);
    expect(err.join("\n")).toMatch(message);
    expect(out).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
    expect(loadControl).not.toHaveBeenCalled();
  });

  describe("wake", () => {
    it("records a window wake with no trigger under an operator-wake id (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();

      expect(await run(["wake", CONVERSATION_ID], d, io, controlDeps().control)).toBe(0);
      const [eventId] = recordedIds(d);
      expect(eventId).toMatch(new RegExp(`^operator-wake-${UUID.source}$`));
      expect(d.owedEventStore.record).toHaveBeenCalledWith(expect.anything(), [
        expect.objectContaining({
          name: "inbound/ready",
          id: eventId,
          data: { conversationId: CONVERSATION_ID, triggerInboundId: null, origin: "window" },
        }),
      ]);
      expect(out).toEqual([
        `Recorded wake ${eventId} for conversation ${CONVERSATION_ID} (2 pending); a running \`cogmo serve\` publishes it.`,
      ]);
      expect(err).toEqual([]);
    });

    it("mints a new id per invocation", async () => {
      const d = deps();

      await run(["wake", CONVERSATION_ID], d, captureIo().io, controlDeps().control);
      await run(["wake", CONVERSATION_ID], d, captureIo().io, controlDeps().control);
      const ids = recordedIds(d);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    });

    it("reports a conversation with no pending message and records nothing (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.agentStore.listPendingInbound.mockResolvedValue([]);

      expect(await run(["wake", CONVERSATION_ID], d, io, controlDeps().control)).toBe(0);
      expect(out).toEqual([
        `Conversation ${CONVERSATION_ID} has no pending message; nothing recorded.`,
      ]);
      expect(err).toEqual([]);
      expect(d.owedEventStore.record).not.toHaveBeenCalled();
    });

    it("reports an unknown conversation on stderr (exit 1)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.agentStore.getConversation.mockResolvedValue(undefined);

      expect(await run(["wake", CONVERSATION_ID], d, io, controlDeps().control)).toBe(1);
      expect(err).toEqual([`No conversation ${CONVERSATION_ID}.`]);
      expect(out).toEqual([]);
      expect(d.owedEventStore.record).not.toHaveBeenCalled();
    });

    it("propagates a store failure instead of reporting an outcome", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.owedEventStore.record.mockRejectedValue(new Error("connection reset"));

      await expect(run(["wake", CONVERSATION_ID], d, io, controlDeps().control)).rejects.toThrow(
        "connection reset",
      );
      expect(out).toEqual([]);
    });
  });

  describe("resume and abandon", () => {
    const TURN_ID = "turn-1";
    const SUBJECT = `Turn ${TURN_ID} of conversation ${CONVERSATION_ID}`;
    const UNREACHABLE = `Conversation ${CONVERSATION_ID}: unreachable; no answer within 60 s.`;

    function holding(turn: Turn | undefined) {
      const d = deps();
      d.agentStore.findHeldTurn.mockResolvedValue(turn);
      return d;
    }

    function paused(generation: number): Turn {
      return { ...turnFixture("paused", { id: TURN_ID }), pauses: generation };
    }

    it("resumes a paused turn with resume_now for its generation (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const { port, control } = controlDeps({ kind: "answered", answer: { kind: "resumed" } });

      expect(await run(["resume", CONVERSATION_ID], holding(paused(3)), io, control)).toBe(0);
      expect(port.send).toHaveBeenCalledExactlyOnceWith({
        executionKey: "handle-message:turn-wake-1",
        updateId: expect.stringMatching(new RegExp(`^${UUID.source}$`)),
        request: { action: "resume_now", generation: 3 },
        deadline: new Date(NOW.getTime() + 60_000),
      });
      expect(out).toEqual([`${SUBJECT}: resumed.`]);
      expect(err).toEqual([]);
    });

    it.each([
      ["a paused turn", paused(1)],
      ["an open turn", turnFixture("open", { id: TURN_ID })],
    ])("abandons %s (exit 0)", async (_label, turn) => {
      const { io, out, err } = captureIo();
      const { port, control } = controlDeps({ kind: "answered", answer: { kind: "abandoned" } });

      expect(await run(["abandon", CONVERSATION_ID], holding(turn), io, control)).toBe(0);
      expect(port.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ request: { action: "abandon" } }),
      );
      expect(out).toEqual([`${SUBJECT}: abandoned.`]);
      expect(err).toEqual([]);
    });

    it.each<[string, TurnControlSent, number, string]>([
      [
        "superseded",
        { kind: "answered", answer: { kind: "superseded", by: "completed" } },
        0,
        "superseded by completed.",
      ],
      [
        "rejected",
        { kind: "rejected", reason: "stale_generation" },
        1,
        "rejected (stale_generation).",
      ],
      [
        "not_running",
        { kind: "not_running" },
        1,
        "not_running; its workflow is closed or unknown.",
      ],
    ])("prints %s with its exit code", async (_label, sent, code, line) => {
      for (const action of ["resume", "abandon"]) {
        const { io, out, err } = captureIo();
        const { control } = controlDeps(sent);

        expect(await run([action, CONVERSATION_ID], holding(paused(1)), io, control)).toBe(code);
        expect(code === 0 ? out : err).toEqual([`${SUBJECT}: ${line}`]);
        expect(code === 0 ? err : out).toEqual([]);
      }
    });

    it("resends a phase rejection under the same update id", async () => {
      const { io, out } = captureIo();
      const { port, control } = controlDeps(
        { kind: "rejected", reason: "phase" },
        { kind: "rejected", reason: "phase" },
        { kind: "answered", answer: { kind: "abandoned" } },
      );

      expect(await run(["abandon", CONVERSATION_ID], holding(paused(1)), io, control)).toBe(0);
      const ids = port.send.mock.calls.map(([sent]) => sent.updateId);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(1);
      const deadlines = port.send.mock.calls.map(([sent]) => sent.deadline.getTime());
      expect(new Set(deadlines)).toEqual(new Set([NOW.getTime() + 60_000]));
      expect(control.phaseRetry.wait).toHaveBeenCalledTimes(2);
      expect(out).toEqual([`${SUBJECT}: abandoned.`]);
    });

    it("sets the deadline at the invocation's start, before the held turn's read", async () => {
      let at = NOW.getTime();
      const { port, control } = controlDeps({ kind: "answered", answer: { kind: "abandoned" } });
      const d = deps();
      d.agentStore.findHeldTurn.mockImplementation(async () => {
        at += 5_000;
        return paused(1);
      });

      await run(["abandon", CONVERSATION_ID], d, captureIo().io, {
        ...control,
        timer: { ...IDLE, now: () => at },
      });
      expect(port.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deadline: new Date(NOW.getTime() + 60_000) }),
      );
    });

    it("prints unreachable when Temporal gives no answer by the deadline (exit 1)", async () => {
      const { io, out, err } = captureIo();
      const handle = mock<WorkflowHandle>();
      handle.executeUpdate.mockRejectedValue(
        new WorkflowUpdateRPCTimeoutOrCancelledError("Workflow update call timeout or cancelled"),
      );
      const workflow = mock<Pick<WorkflowClient, "getHandle" | "withDeadline">>();
      workflow.getHandle.mockReturnValue(handle);
      workflow.withDeadline.mockImplementation((_deadline, fn) => fn());
      const control: TurnControlCliDeps = {
        withTurnControl: (use) => use(temporalTurnControl(workflow, IDLE)),
        phaseRetry: { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) },
        timer: IDLE,
      };

      for (const action of ["resume", "abandon"]) {
        expect(await run([action, CONVERSATION_ID], holding(paused(1)), io, control)).toBe(1);
      }
      expect(handle.executeUpdate).toHaveBeenCalledTimes(2);
      expect(err).toEqual([UNREACHABLE, UNREACHABLE]);
      expect(out).toEqual([]);
    });

    it("prints unreachable at the deadline when the held turn's read never settles (exit 1)", async () => {
      const { io, out, err } = captureIo();
      const { withTurnControl, control } = controlDeps({
        kind: "answered",
        answer: { kind: "abandoned" },
      });
      const { timer, sleep, expire } = manualTimer(NOW.getTime());
      const d = deps();
      d.agentStore.getConversation.mockReturnValue(new Promise(() => undefined));

      const exit = run(["abandon", CONVERSATION_ID], d, io, { ...control, timer });
      await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(60_000, expect.any(AbortSignal)));
      expire();
      expect(await exit).toBe(1);
      expect(withTurnControl).not.toHaveBeenCalled();
      expect(err).toEqual([UNREACHABLE]);
      expect(out).toEqual([]);
    });

    it("prints a phase rejection past three retries (exit 1)", async () => {
      const { io, err } = captureIo();
      const phase: TurnControlSent = { kind: "rejected", reason: "phase" };
      const { port, control } = controlDeps(phase, phase, phase, phase);

      expect(await run(["resume", CONVERSATION_ID], holding(paused(1)), io, control)).toBe(1);
      expect(port.send).toHaveBeenCalledTimes(4);
      expect(err).toEqual([`${SUBJECT}: rejected (phase).`]);
    });

    it("mints a new update id per invocation", async () => {
      const { port, control } = controlDeps(
        { kind: "answered", answer: { kind: "abandoned" } },
        { kind: "answered", answer: { kind: "abandoned" } },
      );
      const d = holding(paused(1));

      await run(["abandon", CONVERSATION_ID], d, captureIo().io, control);
      await run(["abandon", CONVERSATION_ID], d, captureIo().io, control);
      const ids = port.send.mock.calls.map(([sent]) => sent.updateId);
      expect(new Set(ids).size).toBe(2);
    });

    it("refuses to resume a turn that isn't paused, without reaching Temporal (exit 1)", async () => {
      const { io, out, err } = captureIo();
      const { withTurnControl, control } = controlDeps();

      expect(
        await run(
          ["resume", CONVERSATION_ID],
          holding(turnFixture("open", { id: TURN_ID })),
          io,
          control,
        ),
      ).toBe(1);
      expect(err).toEqual([`${SUBJECT}: not_paused (open).`]);
      expect(out).toEqual([]);
      expect(withTurnControl).not.toHaveBeenCalled();
    });

    it.each(["resume", "abandon"])(
      "%s prints no_turn for a conversation that holds none (exit 1)",
      async (action) => {
        const { io, out, err } = captureIo();
        const { withTurnControl, control } = controlDeps();

        expect(await run([action, CONVERSATION_ID], holding(undefined), io, control)).toBe(1);
        expect(err).toEqual([`Conversation ${CONVERSATION_ID}: no_turn.`]);
        expect(out).toEqual([]);
        expect(withTurnControl).not.toHaveBeenCalled();
      },
    );

    it.each(["resume", "abandon"])(
      "%s reports an unknown conversation (exit 1)",
      async (action) => {
        const { io, out, err } = captureIo();
        const d = holding(paused(1));
        d.agentStore.getConversation.mockResolvedValue(undefined);
        const { withTurnControl, control } = controlDeps();

        expect(await run([action, CONVERSATION_ID], d, io, control)).toBe(1);
        expect(err).toEqual([`No conversation ${CONVERSATION_ID}.`]);
        expect(out).toEqual([]);
        expect(d.agentStore.findHeldTurn).not.toHaveBeenCalled();
        expect(withTurnControl).not.toHaveBeenCalled();
      },
    );

    it("propagates a failure outside the port's contract instead of reporting an outcome", async () => {
      const { io, out, err } = captureIo();
      const { port, control } = controlDeps();
      port.send.mockRejectedValue(new Error("a bug"));

      await expect(
        run(["abandon", CONVERSATION_ID], holding(paused(1)), io, control),
      ).rejects.toThrow("a bug");
      expect(out).toEqual([]);
      expect(err).toEqual([]);
    });
  });
});
