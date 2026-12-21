import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AgentStore } from "../agent/store/index.js";
import { OwedEventSchema } from "../temporal/owed/events.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import { type CliIo, type LoadDeps, runCli } from "./run.js";
import { type TurnCliDeps, turnCli } from "./turn.js";

const CONVERSATION_ID = "019d0000-0000-7000-8000-0000000000c1";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function deps() {
  const agentStore = mock<Pick<AgentStore, "getConversation" | "listPendingInbound">>();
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

function run(argv: readonly string[], d: TurnCliDeps, io: CliIo): Promise<number> {
  return runCli(
    turnCli(io, async () => d),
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
  ])("prints help for %j on stdout, exits 0, and loads nothing", async (argv, heading) => {
    const loadDeps = vi.fn<LoadDeps<TurnCliDeps>>(async () => deps());
    const { io, out, err } = captureIo();

    expect(await runCli(turnCli(io, loadDeps), argv, io)).toBe(0);
    expect(out.join("\n")).toMatch(heading);
    expect(err).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it.each([
    [["frobnicate"], /Not a valid subcommand name/],
    [["wake"], /No value provided for conversation-id/],
    [["wake", ""], /argument 2 is empty/],
    [["wake", "not-a-uuid"], /expected a lowercase UUID/],
    [["wake", CONVERSATION_ID, "extra"], /Unknown arguments/],
  ])("rejects %j with exit 2 before loading anything", async (argv, message) => {
    const loadDeps = vi.fn<LoadDeps<TurnCliDeps>>(async () => deps());
    const { io, out, err } = captureIo();

    expect(await runCli(turnCli(io, loadDeps), argv, io)).toBe(2);
    expect(err.join("\n")).toMatch(message);
    expect(out).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  describe("wake", () => {
    it("records a window wake with no trigger under an operator-wake id (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();

      expect(await run(["wake", CONVERSATION_ID], d, io)).toBe(0);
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

      await run(["wake", CONVERSATION_ID], d, captureIo().io);
      await run(["wake", CONVERSATION_ID], d, captureIo().io);
      const ids = recordedIds(d);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
    });

    it("reports a conversation with no pending message and records nothing (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.agentStore.listPendingInbound.mockResolvedValue([]);

      expect(await run(["wake", CONVERSATION_ID], d, io)).toBe(0);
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

      expect(await run(["wake", CONVERSATION_ID], d, io)).toBe(1);
      expect(err).toEqual([`No conversation ${CONVERSATION_ID}.`]);
      expect(out).toEqual([]);
      expect(d.owedEventStore.record).not.toHaveBeenCalled();
    });

    it("propagates a store failure instead of reporting an outcome", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.owedEventStore.record.mockRejectedValue(new Error("connection reset"));

      await expect(run(["wake", CONVERSATION_ID], d, io)).rejects.toThrow("connection reset");
      expect(out).toEqual([]);
    });
  });
});
