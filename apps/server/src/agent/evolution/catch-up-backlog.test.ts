import { describe, expect, it, vi } from "vitest";
import { fakeRunInTx, mockAgentStore } from "../../test/factories.js";
import type { AgentStore, HeldExtractedTurn } from "../store/index.js";
import { catchUpEvents, planCatchUp } from "./catch-up-backlog.js";
import { OBSERVER_TURN_CALLS_PER_DAY } from "./observation/daily-budget.js";

const NOW = new Date("2026-05-05T12:00:00Z");

const unread = (conversationId: string, turns: number, userId = "user-1") => ({
  conversationId,
  userId,
  corrections: turns,
  memories: turns,
  held: 0,
  heldExtracted: 0,
});

function plan(
  conversations: ReadonlyArray<ReturnType<typeof unread>>,
  used: Readonly<Record<string, number>>,
  overrides: Partial<AgentStore> = {},
) {
  const store = mockAgentStore({
    listUnreadTurnCounts: vi.fn().mockResolvedValue(conversations),
    listFireCalls: vi.fn<AgentStore["listFireCalls"]>(async (_tx, { userId }) => [
      { createdAt: NOW, modelCalls: used[userId] ?? 0 },
    ]),
    ...overrides,
  });
  return planCatchUp({ runInTx: fakeRunInTx, store, clock: () => NOW });
}

const admitted = (backlog: Awaited<ReturnType<typeof plan>>) =>
  backlog.filter((c) => c.admitted).map((c) => c.conversationId);

describe("planCatchUp", () => {
  it("admits conversations in order while the day's budget has room", async () => {
    const backlog = await plan([unread("a", 50), unread("b", 80), unread("c", 1)], {
      "user-1": OBSERVER_TURN_CALLS_PER_DAY - 200,
    });

    // `a` leaves 100 calls, which `b` starts on and passes; `c` waits.
    expect(admitted(backlog)).toEqual(["a", "b"]);
    expect(backlog).toHaveLength(3);
  });

  it("holds each user to a budget of their own", async () => {
    const backlog = await plan([unread("a", 1), unread("b", 1, "user-2")], {
      "user-1": OBSERVER_TURN_CALLS_PER_DAY,
    });

    expect(admitted(backlog)).toEqual(["b"]);
  });
});

describe("a conversation with only held turns", () => {
  const HELD = [{ ...unread("a", 0), held: 2 }];
  const restricted: Partial<AgentStore> = {
    getProfile: vi.fn<AgentStore["getProfile"]>(async (tx, id) => {
      const profile = await mockAgentStore().getProfile(tx, id);
      return profile && { ...profile, memoryScope: { compartments: ["misc"], trust: ["any"] } };
    }),
  };

  it("is left out while a rule holds them", async () => {
    const getMemoryRules = vi
      .fn()
      .mockResolvedValue([
        { rule: "Don't save my health.", profileId: null, fromUser: true, origin: null },
      ]);

    expect(await plan(HELD, {}, { ...restricted, getMemoryRules })).toEqual([]);
  });

  it("counts the stored extractions whose profile no rule holds", async () => {
    const held = (id: string): HeldExtractedTurn => ({
      id,
      extraction: {
        phase: "memories",
        runId: "r",
        profileId: "p",
        seesUserRules: false,
        items: [],
        dropped: { noEvidence: 0 },
      },
    });
    const listHeldExtractedTurns = vi.fn().mockResolvedValue([held("t1"), held("t2")]);

    expect(
      await plan(
        [{ ...unread("a", 0), heldExtracted: 2 }],
        {},
        { ...restricted, listHeldExtractedTurns },
      ),
    ).toMatchObject([{ conversationId: "a", memories: 2 }]);
  });

  it("is listed once no rule does, since a fire would read them", async () => {
    expect(await plan(HELD, {}, restricted)).toEqual([
      { conversationId: "a", corrections: 0, memories: 2, admitted: true },
    ]);
  });
});

describe("catchUpEvents", () => {
  it("starts one chain per admitted conversation, spread out, under the request's ids", () => {
    const events = catchUpEvents(
      [
        { ...unread("a", 1), admitted: true },
        { ...unread("b", 1), admitted: false },
        { ...unread("c", 1), admitted: true },
      ],
      "request-1",
    );

    expect(events).toEqual(
      [
        { conversationId: "a", delaySeconds: 0 },
        { conversationId: "c", delaySeconds: 15 },
      ].map(({ conversationId, delaySeconds }) => ({
        name: "observer/backlog-delayed",
        id: `observer-follow-up-delay:catch-up:request-1:${conversationId}`,
        data: {
          conversationId,
          chain: 0,
          runId: `catch-up:request-1:${conversationId}`,
          delaySeconds,
        },
      })),
    );
  });
});
