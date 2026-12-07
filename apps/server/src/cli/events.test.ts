import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OperatorOutcome, OwedEventStore, RefusedRow } from "../temporal/store/index.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import { type EventsCliDeps, eventsCli } from "./events.js";
import { type CliIo, type LoadDeps, runCli } from "./run.js";

const NOW = new Date("2026-09-25T08:00:00.000Z");
const EVENT_ID = "inbound-arrived-019d0000-0000-7000-8000-000000000001";

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

function refusedRow(overrides: Partial<RefusedRow>): RefusedRow {
  return {
    id: "019d0000-0000-7000-8000-0000000000aa",
    eventId: EVENT_ID,
    name: "inbound/arrived",
    reason: "invalid_event",
    issues: "data.conversationId: expected string",
    createdAt: ago(90_000),
    ...overrides,
  };
}

function deps() {
  const owedEventStore = mock<OwedEventStore>();
  owedEventStore.inspect.mockResolvedValue({ refused: [], pending: { count: 0, oldestAt: null } });
  owedEventStore.retry.mockResolvedValue({ kind: "transitioned" });
  owedEventStore.discard.mockResolvedValue({ kind: "transitioned" });
  return { runInTx: fakeRunInTx, owedEventStore };
}

function run(argv: readonly string[], d: EventsCliDeps, io: CliIo): Promise<number> {
  return runCli(
    eventsCli(io, async () => d),
    argv,
    io,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("eventsCli", () => {
  it.each([
    [[], /^events/],
    [["--help"], /^events/],
    [["owed"], /^events owed/],
    [["owed", "--help"], /^events owed/],
    [["owed", "list", "--help"], /^events owed list/],
    [["owed", "retry", "--help"], /^events owed retry/],
    [["owed", "discard", "--help"], /^events owed discard/],
  ])("prints help for %j on stdout, exits 0, and loads nothing", async (argv, heading) => {
    const loadDeps = vi.fn<LoadDeps<EventsCliDeps>>(async () => deps());
    const { io, out, err } = captureIo();

    expect(await runCli(eventsCli(io, loadDeps), argv, io)).toBe(0);
    expect(out.join("\n")).toMatch(heading);
    expect(err).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it.each([
    [["frobnicate"], /Not a valid subcommand name/],
    [["owed", "frobnicate"], /Not a valid subcommand name/],
    [["owed", "retry"], /No value provided for event-id/],
    [["owed", "discard"], /No value provided for event-id/],
    [["owed", "retry", ""], /argument 3 is empty/],
    [["owed", "retry", "  "], /expected a value/],
    [["owed", "discard", "--all"], /Unknown arguments|expected a value/],
    [["owed", "retry", EVENT_ID, "extra"], /Unknown arguments/],
    [["owed", "list", "extra"], /Unknown arguments/],
  ])("rejects %j with exit 2 before loading anything", async (argv, message) => {
    const loadDeps = vi.fn<LoadDeps<EventsCliDeps>>(async () => deps());
    const { io, out, err } = captureIo();

    expect(await runCli(eventsCli(io, loadDeps), argv, io)).toBe(2);
    expect(err.join("\n")).toMatch(message);
    expect(out).toEqual([]);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  describe("list", () => {
    it("reports nothing pending and nothing refused (exit 0)", async () => {
      const { io, out, err } = captureIo();

      expect(await run(["owed", "list"], deps(), io)).toBe(0);
      expect(out).toEqual(["Pending: none.", "Refused: none."]);
      expect(err).toEqual([]);
    });

    it("prints the pending summary and one line per refused row (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();
      d.owedEventStore.inspect.mockResolvedValue({
        pending: { count: 3, oldestAt: ago(42_000) },
        refused: [
          refusedRow({}),
          refusedRow({
            id: "019d0000-0000-7000-8000-0000000000bb",
            eventId: "bad-1",
            name: null,
            reason: "unparseable",
            issues: "expected an object;\n\tgot an array",
            createdAt: ago(3 * 86_400_000 + 5_000),
          }),
        ],
      });

      expect(await run(["owed", "list"], d, io)).toBe(0);
      expect(out).toEqual([
        "Pending: 3, the oldest 42s old.",
        "Refused: 2.",
        "id\tevent id\tname\treason\tissues\tage",
        `019d0000-0000-7000-8000-0000000000aa\t${EVENT_ID}\tinbound/arrived\tinvalid_event\tdata.conversationId: expected string\t1m`,
        "019d0000-0000-7000-8000-0000000000bb\tbad-1\t-\tunparseable\texpected an object; got an array\t3d",
      ]);
      expect(err).toEqual([]);
    });

    it("replaces control and format characters in the event id, name and issues with a space", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.owedEventStore.inspect.mockResolvedValue({
        pending: { count: 0, oldestAt: null },
        refused: [
          refusedRow({
            eventId: "bad\t\u001b[2Kid",
            name: "inbound/arrived\t\u001b[31mred\u202egnp.exe\u200bx",
            issues: "bad\u001b]0;title\u0007 value\u009b2J\u0000end\u2066",
          }),
        ],
      });

      expect(await run(["owed", "list"], d, io)).toBe(0);
      expect(out[3]).toBe(
        "019d0000-0000-7000-8000-0000000000aa\tbad [2Kid\tinbound/arrived [31mred gnp.exe x\tinvalid_event\tbad ]0;title value 2J end \t1m",
      );
    });

    it.each([
      [0, "0s"],
      [59_999, "59s"],
      [60_000, "1m"],
      [3_599_999, "59m"],
      [3_600_000, "1h"],
      [86_399_999, "23h"],
      [86_400_000, "1d"],
      [-5_000, "0s"],
    ])("prints an age of %i ms as %s", async (ms, age) => {
      const { io, out } = captureIo();
      const d = deps();
      d.owedEventStore.inspect.mockResolvedValue({
        pending: { count: 1, oldestAt: ago(ms) },
        refused: [],
      });

      expect(await run(["owed", "list"], d, io)).toBe(0);
      expect(out[0]).toBe(`Pending: 1, the oldest ${age} old.`);
    });

    it("propagates a store failure instead of printing a view", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.owedEventStore.inspect.mockRejectedValue(new Error("connection reset"));

      await expect(run(["owed", "list"], d, io)).rejects.toThrow("connection reset");
      expect(out).toEqual([]);
    });
  });

  describe.each([
    [
      "retry",
      /^Returned owed event .+ to pending\. A running `cogmo serve` tries it again; `cogmo events owed list` shows it if it is refused again\.$/,
    ],
    ["discard", /^Deleted the refused row of owed event .+, unpublished\.$/],
  ] as const)("%s", (verb, done) => {
    it("transitions the refused row by its event id (exit 0)", async () => {
      const { io, out, err } = captureIo();
      const d = deps();

      expect(await run(["owed", verb, EVENT_ID], d, io)).toBe(0);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(done);
      expect(out[0]).toContain(EVENT_ID);
      expect(err).toEqual([]);
      expect(d.owedEventStore[verb]).toHaveBeenCalledWith(expect.anything(), EVENT_ID);
    });

    it.each([
      [{ kind: "stale" }, `Owed event ${EVENT_ID} is already pending and waits for the relay.`],
      [{ kind: "not_found" }, `No owed event ${EVENT_ID}.`],
    ] satisfies ReadonlyArray<[OperatorOutcome, string]>)(
      "reports %j on stderr (exit 1)",
      async (outcome, message) => {
        const { io, out, err } = captureIo();
        const d = deps();
        d.owedEventStore[verb].mockResolvedValue(outcome);

        expect(await run(["owed", verb, EVENT_ID], d, io)).toBe(1);
        expect(err.join("\n")).toContain(message);
        expect(out).toEqual([]);
      },
    );

    it.each([
      [{ kind: "transitioned" }, "out"],
      [{ kind: "stale" }, "err"],
      [{ kind: "not_found" }, "err"],
    ] satisfies ReadonlyArray<[OperatorOutcome, "out" | "err"]>)(
      "prints a control character in the echoed event id as a space on %j",
      async (outcome, stream) => {
        const captured = captureIo();
        const d = deps();
        d.owedEventStore[verb].mockResolvedValue(outcome);

        await run(["owed", verb, "in-1\n\u001b[2Kx"], d, captured.io);
        const [line] = captured[stream];
        expect(line).toContain("in-1 [2Kx");
        expect(captured[stream].join("")).not.toMatch(/\p{Cc}/u);
      },
    );

    it("propagates a store failure instead of reporting an outcome", async () => {
      const { io, out } = captureIo();
      const d = deps();
      d.owedEventStore[verb].mockRejectedValue(new Error("connection reset"));

      await expect(run(["owed", verb, EVENT_ID], d, io)).rejects.toThrow("connection reset");
      expect(out).toEqual([]);
    });
  });
});
