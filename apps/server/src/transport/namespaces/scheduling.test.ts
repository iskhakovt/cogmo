/**
 * `Transport.scheduling.{list, disable, enable, delete}` — operator-facing
 * scheduled-task admin surface used by `/schedules` in the Telegram
 * adapter. Identity check, ownership enforcement, idempotency, and
 * UUID-shape rejection are the meaningful contracts; the underlying
 * `AgentStore` is mocked.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentStore, ScheduledTask } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import type { TransportStore } from "../store/index.js";
import { createScheduling } from "./scheduling.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const KNOWN_HANDLE = "tg-known";
const UNKNOWN_HANDLE = "tg-impostor";
const USER_ID = "019e2900-0000-7000-8000-000000000aaa";
const OTHER_USER_ID = "019e2900-0000-7000-8000-000000000bbb";
const TASK_ID = "019e2900-0000-7000-8000-000000000001";

function makeTransportStore(): TransportStore {
  const ts = mockTransportStore();
  vi.mocked(ts.resolveUser).mockImplementation(async (_tx, _channelId, handle) =>
    handle === KNOWN_HANDLE ? { userId: USER_ID } : undefined,
  );
  return ts;
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: TASK_ID,
    scheduleId: "019e2900-0000-7000-8000-000000000055",
    userId: USER_ID,
    profileId: "019e2900-0000-7000-8000-000000000099",
    kind: "recurring",
    cron: "0 9 * * *",
    timezone: "UTC",
    prompt: "morning briefing",
    nextRunAt: new Date("2026-06-01T09:00:00Z"),
    lastRunAt: null,
    lastDispatchedFor: null,
    enabled: true,
    lateness: { kind: "next_occurrence" },
    origin: { kind: "unclassed" },
    source: "agent",
    createdAt: new Date("2026-05-14T18:00:00Z"),
    ...overrides,
  };
}

function makeScheduling(opts: { agentStore?: AgentStore; transportStore?: TransportStore } = {}) {
  return createScheduling({
    channelId: "ch-1",
    runInTx: fakeRunInTx,
    transportStore: opts.transportStore ?? makeTransportStore(),
    agentStore: opts.agentStore ?? mockAgentStore(),
  });
}

// --- list ---------------------------------------------------------------

describe("Transport.scheduling.list", () => {
  it("returns the user's scheduled tasks as admin entries", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.listScheduledTasks).mockResolvedValue([
      makeTask({ id: TASK_ID, prompt: "a" }),
      makeTask({ id: "019e2900-0000-7000-8000-000000000002", prompt: "b", enabled: false }),
    ]);
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.list(KNOWN_HANDLE);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error("unreachable");
    expect(result.value).toHaveLength(2);
    expect(result.value[0]).toMatchObject({ id: TASK_ID, prompt: "a", enabled: true });
    expect(result.value[1]).toMatchObject({ enabled: false });
    // Projection drops userId/profileId/source/lateness.
    expect(result.value[0]).not.toHaveProperty("userId");
    expect(result.value[0]).not.toHaveProperty("profileId");
    expect(result.value[0]).not.toHaveProperty("source");
  });

  it("scopes the store call to the authenticated user", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.listScheduledTasks).mockResolvedValue([]);
    const scheduling = makeScheduling({ agentStore });

    await scheduling.list(KNOWN_HANDLE);
    expect(agentStore.listScheduledTasks).toHaveBeenCalledWith(expect.anything(), USER_ID);
  });

  it("rejects unknown handles with identity_rejected", async () => {
    const scheduling = makeScheduling();
    const result = await scheduling.list(UNKNOWN_HANDLE);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.code).toBe("identity_rejected");
  });
});

// --- disable / enable ---------------------------------------------------

describe("Transport.scheduling.disable", () => {
  it("flips enabled=false on the user's own task and reports alreadyAtState=false", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask({ enabled: true }));
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.disable(KNOWN_HANDLE, TASK_ID);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error("unreachable");
    expect(result.value).toEqual({ id: TASK_ID, alreadyAtState: false });
    expect(agentStore.disableScheduledTask).toHaveBeenCalledWith(expect.anything(), TASK_ID);
  });

  it("is idempotent on already-disabled rows (alreadyAtState=true, no store write)", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask({ enabled: false }));
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.disable(KNOWN_HANDLE, TASK_ID);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error("unreachable");
    expect(result.value.alreadyAtState).toBe(true);
    expect(agentStore.disableScheduledTask).not.toHaveBeenCalled();
    expect(agentStore.enableScheduledTask).not.toHaveBeenCalled();
  });

  it("refuses cross-user ids with schedule_not_found (opaque, doesn't leak existence)", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask({ userId: OTHER_USER_ID }));
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.disable(KNOWN_HANDLE, TASK_ID);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    // Same code as unknown id — adversary can't distinguish
    // "doesn't exist" from "owned by another user".
    expect(result.error).toEqual({ code: "schedule_not_found", id: TASK_ID });
    expect(agentStore.disableScheduledTask).not.toHaveBeenCalled();
    expect(agentStore.enableScheduledTask).not.toHaveBeenCalled();
  });

  it("returns schedule_not_found for unknown ids", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(undefined);
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.disable(KNOWN_HANDLE, TASK_ID);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.code).toBe("schedule_not_found");
  });

  it("rejects non-UUID ids with schedule_id_malformed before any DB hit", async () => {
    const agentStore = mockAgentStore();
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.disable(KNOWN_HANDLE, "not-a-uuid");
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error).toEqual({ code: "schedule_id_malformed", id: "not-a-uuid" });
    // No DB calls — the UUID-shape gate fires before identity check
    // and store lookup.
    expect(agentStore.getScheduledTask).not.toHaveBeenCalled();
    expect(agentStore.disableScheduledTask).not.toHaveBeenCalled();
    expect(agentStore.enableScheduledTask).not.toHaveBeenCalled();
  });

  it("rejects unknown handles with identity_rejected (after UUID-shape check)", async () => {
    const scheduling = makeScheduling();
    const result = await scheduling.disable(UNKNOWN_HANDLE, TASK_ID);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.code).toBe("identity_rejected");
  });
});

describe("Transport.scheduling.enable", () => {
  it("flips enabled=true on the user's own (currently-disabled) task", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask({ enabled: false }));
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.enable(KNOWN_HANDLE, TASK_ID);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error("unreachable");
    expect(result.value).toEqual({ id: TASK_ID, alreadyAtState: false });
    expect(agentStore.enableScheduledTask).toHaveBeenCalledWith(expect.anything(), TASK_ID);
  });

  it("refuses a one-off that has fired with schedule_already_fired", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(
      makeTask({ kind: "one_off", cron: null, enabled: false, lastRunAt: new Date() }),
    );
    vi.mocked(agentStore.enableScheduledTask).mockResolvedValue({ kind: "already_fired" });
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.enable(KNOWN_HANDLE, TASK_ID);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error).toEqual({ code: "schedule_already_fired", id: TASK_ID });
  });

  describe("a recurring task at its final slot", () => {
    // croner searches no further than the year 2999: a yearly cron's last slot.
    const FINAL = new Date("2999-01-01T00:00:00Z");

    afterEach(() => {
      vi.useRealTimers();
    });

    async function enableAt(now: Date, task: Partial<ScheduledTask>) {
      vi.useFakeTimers({ now, toFake: ["Date"] });
      const agentStore = mockAgentStore();
      vi.mocked(agentStore.getScheduledTask).mockResolvedValue(
        makeTask({ cron: "0 0 1 1 *", enabled: false, nextRunAt: FINAL, ...task }),
      );
      vi.mocked(agentStore.enableScheduledTask).mockResolvedValue({ kind: "enabled" });
      const result = await makeScheduling({ agentStore }).enable(KNOWN_HANDLE, TASK_ID);
      return { result, agentStore };
    }

    it("refuses it once the slot has fired, with schedule_exhausted", async () => {
      const { result, agentStore } = await enableAt(new Date("2999-06-01T00:00:00Z"), {
        lastRunAt: FINAL,
      });

      expect(result._unsafeUnwrapErr()).toEqual({ code: "schedule_exhausted", id: TASK_ID });
      expect(agentStore.enableScheduledTask).not.toHaveBeenCalled();
    });

    it.each([
      ["still ahead", new Date("2998-06-01T00:00:00Z"), null],
      ["due exactly now", FINAL, null],
      ["past and never fired", new Date("2999-06-01T00:00:00Z"), new Date("2998-01-01T00:00:00Z")],
    ])("enables it while the slot is %s: the tick fires it", async (_label, now, lastRunAt) => {
      const { result, agentStore } = await enableAt(now, { lastRunAt });

      expect(result._unsafeUnwrap()).toEqual({ id: TASK_ID, alreadyAtState: false });
      expect(agentStore.enableScheduledTask).toHaveBeenCalledWith(expect.anything(), TASK_ID);
    });

    it("enables a task whose schedule does not parse: the tick disables it again", async () => {
      const { result } = await enableAt(new Date("2999-06-01T00:00:00Z"), {
        timezone: "Nowhere/Bad",
        lastRunAt: FINAL,
      });

      expect(result._unsafeUnwrap()).toEqual({ id: TASK_ID, alreadyAtState: false });
    });
  });

  it("is idempotent on already-enabled rows", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask({ enabled: true }));
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.enable(KNOWN_HANDLE, TASK_ID);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) throw new Error("unreachable");
    expect(result.value.alreadyAtState).toBe(true);
    expect(agentStore.disableScheduledTask).not.toHaveBeenCalled();
    expect(agentStore.enableScheduledTask).not.toHaveBeenCalled();
  });
});

// --- delete -------------------------------------------------------------

describe("Transport.scheduling.delete", () => {
  it("deletes the user's own task", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask());
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.delete(KNOWN_HANDLE, TASK_ID);
    expect(result.isOk()).toBe(true);
    expect(agentStore.deleteScheduledTask).toHaveBeenCalledWith(expect.anything(), TASK_ID);
  });

  it("refuses cross-user ids", async () => {
    const agentStore = mockAgentStore();
    vi.mocked(agentStore.getScheduledTask).mockResolvedValue(makeTask({ userId: OTHER_USER_ID }));
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.delete(KNOWN_HANDLE, TASK_ID);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.code).toBe("schedule_not_found");
    expect(agentStore.deleteScheduledTask).not.toHaveBeenCalled();
  });

  it("rejects non-UUID ids with schedule_id_malformed before any DB hit", async () => {
    const agentStore = mockAgentStore();
    const scheduling = makeScheduling({ agentStore });

    const result = await scheduling.delete(KNOWN_HANDLE, "abc");
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.code).toBe("schedule_id_malformed");
    expect(agentStore.getScheduledTask).not.toHaveBeenCalled();
    expect(agentStore.deleteScheduledTask).not.toHaveBeenCalled();
  });

  it("rejects unknown handles", async () => {
    const scheduling = makeScheduling();
    const result = await scheduling.delete(UNKNOWN_HANDLE, TASK_ID);
    expect(result.isErr()).toBe(true);
    if (result.isOk()) throw new Error("unreachable");
    expect(result.error.code).toBe("identity_rejected");
  });
});
