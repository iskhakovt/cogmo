import { describe, expect, it } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { RecordOutcome } from "../../temporal/store/index.js";
import { someoneThere } from "../../test/someone-there.js";
import type { ScheduledTask, ScheduleFire } from "../store/index.js";
import {
  type AdmitScheduledFireDeps,
  admitScheduledFire,
  buildSyntheticInboundContent,
} from "./admit-scheduled-fire.js";

const FAKE_TX = { __mockTx: true } as never;
const runInTx: Transactor = (cb) => cb(FAKE_TX);
const idleTimeoutMs = 5 * 60_000;

const SLOT = "2026-05-14T09:00:00.000Z";
const NOW = new Date("2026-05-14T09:01:00.000Z");
const CHANNEL = {
  channelId: "ch-1",
  channelType: "telegram",
  platformAddress: "42",
  receive: "routed" as const,
};

/** An in-memory world the fake stores read and write, logging each call in order. */
interface World {
  task: ScheduledTask | undefined;
  fires: Map<string, ScheduleFire>;
  /** The conversation {@link CHANNEL} is on, by a session opened a day ago. */
  conversation: { id: string; lastMessageAt: Date | undefined } | undefined;
  reachable: Array<typeof CHANNEL>;
  inbounds: Map<string, { id: string; conversationId: string; content: string }>;
  owed: OwedEvent[];
  recordOutcome: RecordOutcome["kind"];
  created: number;
  calls: string[];
  now: Date;
}

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    scheduleId: "schedule-1",
    userId: "user-1",
    profileId: "profile-1",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    prompt: "morning briefing",
    nextRunAt: new Date("2026-05-15T09:00:00.000Z"),
    lastRunAt: new Date(SLOT),
    lastDispatchedFor: null,
    enabled: true,
    lateness: { kind: "next_occurrence" },
    origin: { kind: "unclassed" },
    source: "wizard",
    createdAt: new Date("2026-05-01T00:00:00.000Z"),
    ...overrides,
  };
}

function world(): World {
  const w: World = {
    task: task(),
    fires: new Map(),
    conversation: undefined,
    reachable: [CHANNEL],
    inbounds: new Map(),
    owed: [],
    recordOutcome: "owed",
    created: 0,
    calls: [],
    now: NOW,
  };
  owe(w, SLOT, null);
  return w;
}

/** The tick's insert of the fire of `slot`, `owed`. */
function owe(w: World, slot: string, expiresAt: Date | null): void {
  w.fires.set(slot, {
    id: `fire-${slot}`,
    scheduleId: "schedule-1",
    scheduledFor: new Date(slot),
    missedSlots: 0,
    expiresAt,
    createdAt: new Date(slot),
    status: "owed",
  });
}

function fireById(w: World, id: string): [string, ScheduleFire] {
  const entry = [...w.fires.entries()].find(([, fire]) => fire.id === id);
  if (entry === undefined) throw new Error(`no fire ${id}`);
  return entry;
}

function deps(w: World): AdmitScheduledFireDeps {
  const log = (call: string) => w.calls.push(call);
  return {
    runInTx,
    isSomeoneThere: someoneThere(() => false),
    idleTimeoutMs,
    clock: () => {
      log("clock");
      return w.now;
    },
    agentStore: {
      lockScheduledTask: async (_tx, id) => {
        log("lockScheduledTask");
        return w.task?.id === id ? w.task : undefined;
      },
      findFire: async (_tx, _taskId, scheduledFor) => {
        log("findFire");
        return w.fires.get(scheduledFor.toISOString());
      },
      setLastDispatchedFor: async (_tx, _id, slot) => {
        log("setLastDispatchedFor");
        if (w.task !== undefined) w.task = { ...w.task, lastDispatchedFor: slot };
      },
      claimFire: async (_tx, id, resolvedAt) => {
        log("claimFire");
        const [slot, fire] = fireById(w, id);
        if (fire.status !== "owed") return { kind: "stale" };
        w.fires.set(slot, { ...fire, status: "dispatched", resolvedAt });
        return { kind: "transitioned" };
      },
      skipFire: async (_tx, id, { reason, resolvedAt }) => {
        log("skipFire");
        const [slot, fire] = fireById(w, id);
        if (fire.status !== "owed") return { kind: "stale" };
        w.fires.set(slot, { ...fire, status: "skipped", skipReason: reason, resolvedAt });
        return { kind: "transitioned" };
      },
      getLastMessageTimes: async () => {
        log("getLastMessageTimes");
        const { id, lastMessageAt } = w.conversation ?? {};
        return new Map(id !== undefined && lastMessageAt ? [[id, lastMessageAt]] : []);
      },
      claimNewestConversation: async () => {
        log("claimNewestConversation");
      },
      lockNewestConversation: async () => {
        throw new Error("held the newest conversation of a user with a chat");
      },
      lockConversation: async () => {
        log("lockConversation");
      },
      findNewestPrivateConversation: async () => {
        throw new Error("asked for the newest conversation of a user with a chat");
      },
      createConversation: async () => {
        log("createConversation");
        w.created += 1;
        const id = `conv-new-${w.created}`;
        return {
          id,
          userId: "user-1",
          profileId: "profile-1",
          isPrivate: true,
          cooldownState: null,
          voiceMode: null,
        };
      },
    },
    transportStore: {
      findReachableChannelsForUserProfile: async () => {
        log("findReachableChannels");
        const current =
          w.conversation === undefined
            ? null
            : {
                sessionId: "session-1",
                conversationId: w.conversation.id,
                openedAt: new Date(NOW.getTime() - 24 * 60 * 60_000),
              };
        return w.reachable.map((channel) => ({ ...channel, current }));
      },
      findInboundByIdempotencyKey: async (_tx, key) => {
        log("findInboundByIdempotencyKey");
        const inbound = w.inbounds.get(key);
        return inbound === undefined
          ? undefined
          : { id: inbound.id, conversationId: inbound.conversationId };
      },
      lockSession: async () => {
        log("lockSession");
        return undefined;
      },
      moveSession: async (_tx, channelId, platformAddress, args) => {
        log("moveSession");
        return {
          session: {
            id: `session-${channelId}`,
            channelId,
            platformAddress,
            conversationId: args.conversationId,
            receive: args.receive,
          } as never,
          closedIds: [],
        };
      },
      persistInbound: async (_tx, params) => {
        log("persistInbound");
        const id = `inbound-${w.inbounds.size + 1}`;
        w.inbounds.set(params.source === "user" ? id : params.idempotencyKey, {
          id,
          conversationId: params.conversationId,
          content: typeof params.content === "string" ? params.content : "",
        });
        return { id };
      },
    },
    owedEvents: {
      record: async (_tx, events) => {
        log("record");
        w.owed.push(...events);
        return events.map(
          (event): RecordOutcome =>
            w.recordOutcome === "owed"
              ? { kind: "owed", row: { id: "owed-1", eventId: event.id, event } as never }
              : { kind: "refused", eventId: event.id, reason: "invalid_event" },
        );
      },
    },
  };
}

function deliver(w: World, scheduledFor: string) {
  return admitScheduledFire(deps(w), { taskId: "task-1", scheduledFor });
}

/** The calls that write, in order. */
function writes(w: World): string[] {
  const writing = new Set([
    "setLastDispatchedFor",
    "claimFire",
    "skipFire",
    "createConversation",
    "moveSession",
    "persistInbound",
    "record",
  ]);
  return w.calls.filter((call) => writing.has(call));
}

describe("admitScheduledFire: what the existing dispatch got wrong", () => {
  it("a fire skipped no_reachable_channel stays skipped when a channel becomes reachable", async () => {
    const w = world();
    w.reachable = [];
    expect(await deliver(w, SLOT)).toEqual({ kind: "skipped", reason: "no_reachable_channel" });
    w.reachable = [CHANNEL];
    expect(await deliver(w, SLOT)).toEqual({ kind: "skipped", reason: "no_reachable_channel" });
  });

  it("a fire of a removed task is not_found", async () => {
    const w = world();
    w.task = undefined;
    expect(await deliver(w, SLOT)).toEqual({ kind: "not_found" });
  });

  it("a fire delivered after a newer one dispatched is superseded", async () => {
    const w = world();
    owe(w, "2026-05-14T10:00:00.000Z", null);
    expect((await deliver(w, "2026-05-14T10:00:00.000Z")).kind).toBe("dispatched");
    expect(await deliver(w, SLOT)).toEqual({ kind: "skipped", reason: "superseded" });
  });
});

describe("admitScheduledFire", () => {
  it("dispatches onto a fresh conversation: the inbound, its owed arrival, the claim and the cursor", async () => {
    const w = world();
    const verdict = await deliver(w, SLOT);

    expect(verdict).toEqual({
      kind: "dispatched",
      conversationId: "conv-new-1",
      inboundId: "inbound-1",
    });
    expect(w.inbounds.get(`task-1:${SLOT}`)).toEqual({
      id: "inbound-1",
      conversationId: "conv-new-1",
      content: buildSyntheticInboundContent(SLOT, 0, "morning briefing"),
    });
    expect(w.owed).toEqual([
      expect.objectContaining({
        id: "inbound-arrived-inbound-1",
        name: "inbound/arrived",
        data: { conversationId: "conv-new-1", inboundMessageId: "inbound-1" },
      }),
    ]);
    expect(w.fires.get(SLOT)).toMatchObject({ status: "dispatched", resolvedAt: NOW });
    expect(w.task?.lastDispatchedFor).toEqual(new Date(SLOT));
  });

  it("writes the cursor, the claim, the rotation, the inbound and the arrival, in that order", async () => {
    const w = world();
    await deliver(w, SLOT);
    expect(writes(w)).toEqual([
      "setLastDispatchedFor",
      "claimFire",
      "createConversation",
      "moveSession",
      "persistInbound",
      "record",
    ]);
  });

  it("locks the task first, then reads, then samples the clock, then holds, then writes", async () => {
    const w = world();
    await deliver(w, SLOT);
    expect(w.calls.slice(0, 8)).toEqual([
      "lockScheduledTask",
      "findFire",
      "findReachableChannels",
      "getLastMessageTimes",
      "clock",
      "claimNewestConversation",
      "setLastDispatchedFor",
      "claimFire",
    ]);
  });

  it("holds a conversation it keeps, and the chat's session, before it writes", async () => {
    const w = world();
    w.conversation = { id: "conv-engaged", lastMessageAt: new Date(NOW.getTime() - 30_000) };
    await deliver(w, SLOT);
    expect(w.calls.slice(4, 8)).toEqual([
      "clock",
      "lockConversation",
      "lockSession",
      "setLastDispatchedFor",
    ]);
  });

  it("reuses an engaged conversation a chat is on, rotating nothing", async () => {
    const w = world();
    w.conversation = { id: "conv-engaged", lastMessageAt: new Date(NOW.getTime() - 30_000) };
    expect(await deliver(w, SLOT)).toMatchObject({
      kind: "dispatched",
      conversationId: "conv-engaged",
    });
    expect(w.calls).not.toContain("createConversation");
    expect(w.calls).not.toContain("moveSession");
  });

  it("reuses an empty conversation a chat is on", async () => {
    const w = world();
    w.conversation = { id: "conv-empty", lastMessageAt: undefined };
    expect(await deliver(w, SLOT)).toMatchObject({
      kind: "dispatched",
      conversationId: "conv-empty",
    });
  });

  it("rotates off an idle conversation, judged by the clock sampled after the reads", async () => {
    const w = world();
    w.conversation = { id: "conv-idle", lastMessageAt: new Date(NOW.getTime() - idleTimeoutMs) };
    expect(await deliver(w, SLOT)).toMatchObject({
      kind: "dispatched",
      conversationId: "conv-new-1",
    });
  });

  it("decides expired before superseded before no_reachable_channel", async () => {
    const all = world();
    all.fires.clear();
    owe(all, SLOT, NOW);
    all.task = task({ lastDispatchedFor: new Date("2026-05-14T10:00:00.000Z") });
    all.reachable = [];
    expect(await deliver(all, SLOT)).toEqual({ kind: "skipped", reason: "expired" });

    const two = world();
    two.task = task({ lastDispatchedFor: new Date(SLOT) });
    two.reachable = [];
    expect(await deliver(two, SLOT)).toEqual({ kind: "skipped", reason: "superseded" });
    expect(writes(two)).toEqual(["skipFire"]);
  });

  it("expires a fire at its deadline, and runs one a millisecond inside it", async () => {
    const at = world();
    at.fires.clear();
    owe(at, SLOT, NOW);
    expect(await deliver(at, SLOT)).toEqual({ kind: "skipped", reason: "expired" });
    expect(at.fires.get(SLOT)).toMatchObject({ status: "skipped", resolvedAt: NOW });

    const inside = world();
    inside.fires.clear();
    owe(inside, SLOT, new Date(NOW.getTime() + 1));
    expect((await deliver(inside, SLOT)).kind).toBe("dispatched");
  });

  it("runs a fire past its deadline once the clock steps back before it", async () => {
    const w = world();
    w.fires.clear();
    owe(w, SLOT, new Date("2026-05-14T09:30:00.000Z"));
    w.now = new Date("2026-05-14T09:10:00.000Z");
    expect((await deliver(w, SLOT)).kind).toBe("dispatched");
  });

  it("expires a fire early once the clock steps forward past its deadline", async () => {
    const w = world();
    w.fires.clear();
    owe(w, SLOT, new Date("2026-05-14T09:30:00.000Z"));
    w.now = new Date("2026-05-14T11:00:00.000Z");
    expect(await deliver(w, SLOT)).toEqual({ kind: "skipped", reason: "expired" });
  });

  it("supersedes a slot equal to the highest dispatched", async () => {
    const w = world();
    w.task = task({ lastDispatchedFor: new Date(SLOT) });
    expect(await deliver(w, SLOT)).toEqual({ kind: "skipped", reason: "superseded" });
  });

  it.each([
    { lateness: { kind: "next_occurrence" as const }, expiresAt: new Date("2026-05-15T09:00:00Z") },
    {
      lateness: { kind: "grace" as const, seconds: 3600 },
      expiresAt: new Date("2026-05-14T10:00:00Z"),
    },
    { lateness: { kind: "none" as const }, expiresAt: null },
  ])(
    "supersedes an older slot delivered after a newer one dispatched, under $lateness.kind",
    async ({ lateness, expiresAt }) => {
      const w = world();
      w.task = task({ lateness });
      w.fires.clear();
      const older = "2026-05-14T08:00:00.000Z";
      owe(w, older, expiresAt);
      owe(w, SLOT, expiresAt);

      expect((await deliver(w, SLOT)).kind).toBe("dispatched");
      expect(await deliver(w, older)).toEqual({ kind: "skipped", reason: "superseded" });
      expect(w.task?.lastDispatchedFor).toEqual(new Date(SLOT));
    },
  );

  it("states the slot and the earlier slots coalesced into it on the inbound", async () => {
    const w = world();
    const owed = expectOwed(w);
    w.fires.set(SLOT, { ...owed, missedSlots: 3 });

    await deliver(w, SLOT);

    expect(w.inbounds.get(`task-1:${SLOT}`)?.content).toBe(
      `[Scheduled task — fire time was ${SLOT}; 3 earlier slots missed]\n\nmorning briefing`,
    );
  });

  it.each([
    [999, "999 earlier slots missed"],
    [1000, "at least 1000 earlier slots missed"],
  ])("states %i missed slots as '%s'", async (missedSlots, wording) => {
    const w = world();
    w.fires.set(SLOT, { ...expectOwed(w), missedSlots });

    await deliver(w, SLOT);

    expect(w.inbounds.get(`task-1:${SLOT}`)?.content).toBe(
      `[Scheduled task — fire time was ${SLOT}; ${wording}]\n\nmorning briefing`,
    );
  });

  it("states no missed slots when none were coalesced", async () => {
    const w = world();
    await deliver(w, SLOT);
    expect(w.inbounds.get(`task-1:${SLOT}`)?.content).toBe(
      `[Scheduled task — fire time was ${SLOT}]\n\nmorning briefing`,
    );
  });

  it("returns a dispatched fire's committed verdict and writes nothing", async () => {
    const w = world();
    const first = await deliver(w, SLOT);
    w.calls = [];
    w.reachable = [];
    expect(await deliver(w, SLOT)).toEqual(first);
    expect(writes(w)).toEqual([]);
  });

  it("returns a skipped fire's committed verdict and writes nothing", async () => {
    const w = world();
    w.fires.set(SLOT, {
      ...expectOwed(w),
      status: "skipped",
      skipReason: "discarded",
      resolvedAt: NOW,
    });
    expect(await deliver(w, SLOT)).toEqual({ kind: "skipped", reason: "discarded" });
    expect(writes(w)).toEqual([]);
  });

  it("returns not_found for a missing fire and writes nothing", async () => {
    const w = world();
    w.fires.clear();
    expect(await deliver(w, SLOT)).toEqual({ kind: "not_found" });
    expect(writes(w)).toEqual([]);
  });

  it("throws for a slot that is no instant: the event's schema admits only one", async () => {
    const w = world();
    await expect(deliver(w, "not-a-date")).rejects.toThrow(/not-a-date/);
    expect(w.calls).toEqual([]);
  });

  it("keys the inbound by the fire's slot, however the event spells it", async () => {
    const w = world();
    const first = await deliver(w, "2026-05-14T09:00:00Z");

    expect([...w.inbounds.keys()]).toEqual([`task-1:${SLOT}`]);
    expect(await deliver(w, SLOT)).toEqual(first);
  });

  it("throws when the arrival's id is refused: the id is new in this transaction", async () => {
    const w = world();
    w.recordOutcome = "refused";
    await expect(deliver(w, SLOT)).rejects.toThrow(/refused before its inbound existed/);
  });

  it("throws when a fire read as owed matches no row on its claim", async () => {
    const w = world();
    const d = deps(w);
    d.agentStore.claimFire = async () => ({ kind: "stale" });
    await expect(admitScheduledFire(d, { taskId: "task-1", scheduledFor: SLOT })).rejects.toThrow(
      /read as owed/,
    );
  });
});

function expectOwed(w: World): Extract<ScheduleFire, { status: "owed" }> {
  const fire = w.fires.get(SLOT);
  if (fire?.status !== "owed") throw new Error("expected the slot's fire owed");
  return fire;
}
