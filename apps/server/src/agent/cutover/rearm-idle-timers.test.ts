import { err, ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { cutoverAt, rebuildAt } from "../../test/handovers.js";
import { createTestDatabase } from "../../test/pglite.js";
import { type AgentStore, DrizzleAgentStore } from "../store/index.js";
import { messages } from "../store/schema.js";
import { rearmIdleTimers } from "./rearm-idle-timers.js";

const HOUR = 60 * 60 * 1000;
const at = new Date("2026-12-08T12:00:00Z");

function setup(replies: ReadonlyArray<{ conversationId: string; messageId: string }>) {
  const agentStore = mock<Pick<AgentStore, "listConversationsAnsweredSince">>();
  agentStore.listConversationsAnsweredSince.mockResolvedValue(replies);
  const dispatcher = mock<Pick<Dispatcher, "emit">>();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  const deps = { runInTx: fakeRunInTx, agentStore, dispatcher, idleTimeoutMs: HOUR };
  return { deps, agentStore, dispatcher };
}

describe("rearmIdleTimers", () => {
  it("re-arms nothing and reads nothing when nothing was written before the row", async () => {
    const { deps, agentStore, dispatcher } = setup([]);

    expect(await rearmIdleTimers(deps, cutoverAt(at, null))).toEqual(ok(0));
    expect(agentStore.listConversationsAnsweredSince).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("reads replies younger than the idle timeout at the stop", async () => {
    const { deps, agentStore } = setup([]);
    const stop = new Date("2026-12-08T11:30:00Z");

    await rearmIdleTimers(deps, cutoverAt(at, stop));

    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-08T10:30:00Z"),
      before: at,
    });
  });

  it("caps the bound at 24 hours before the row when the stop is older than that less the timeout", async () => {
    const { deps, agentStore } = setup([]);
    // 23.5 hours before the row: less the hour-long timeout, past the 24-hour cap.
    const stop = new Date("2026-12-07T12:30:00Z");

    await rearmIdleTimers(deps, cutoverAt(at, stop));

    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-07T12:00:00Z"),
      before: at,
    });
  });

  it("reads past the stop when it is over 24 hours before the row, so no reply qualifies", async () => {
    const { deps, agentStore } = setup([]);
    const stop = new Date("2026-12-06T12:00:00Z");

    await rearmIdleTimers(deps, cutoverAt(at, stop));

    // The bound lies after the stop, and so after every row the stop bounds.
    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-07T12:00:00Z"),
      before: at,
    });
  });

  it("reads the whole day before a rebuild, whenever the stop was", async () => {
    const { deps, agentStore } = setup([]);

    await rearmIdleTimers(deps, rebuildAt(at));

    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(expect.anything(), {
      after: new Date("2026-12-07T12:00:00Z"),
      before: at,
    });
  });

  it("emits response/ready for each reply, one dispatcher call per reply, with the turn's id", async () => {
    const replies = [
      { conversationId: "conv-a", messageId: "msg-1" },
      { conversationId: "conv-b", messageId: "msg-2" },
    ];
    const { deps, dispatcher } = setup(replies);

    const result = await rearmIdleTimers(deps, cutoverAt(at, at));

    expect(result).toEqual(ok(2));
    expect(dispatcher.emit.mock.calls).toEqual([
      [
        [
          {
            name: "response/ready",
            id: "response-ready-msg-1",
            data: { conversationId: "conv-a", messageId: "msg-1" },
          },
        ],
      ],
      [
        [
          {
            name: "response/ready",
            id: "response-ready-msg-2",
            data: { conversationId: "conv-b", messageId: "msg-2" },
          },
        ],
      ],
    ]);
  });

  it("emits the same events on a second run over the same rows", async () => {
    const { deps, dispatcher } = setup([{ conversationId: "conv-a", messageId: "msg-1" }]);

    await rearmIdleTimers(deps, cutoverAt(at, at));
    await rearmIdleTimers(deps, cutoverAt(at, at));

    const [first, second] = dispatcher.emit.mock.calls;
    expect(first).toEqual(second);
  });

  it("stops at the first refused emit and returns the dispatcher's error", async () => {
    const { deps, dispatcher } = setup([
      { conversationId: "conv-a", messageId: "msg-1" },
      { conversationId: "conv-b", messageId: "msg-2" },
    ]);
    const refusal = { kind: "invalid_event" as const, event: "response/ready", issues: "bad" };
    dispatcher.emit.mockResolvedValueOnce(err(refusal));

    expect(await rearmIdleTimers(deps, cutoverAt(at, at))).toEqual(err(refusal));
    expect(dispatcher.emit).toHaveBeenCalledTimes(1);
  });

  describe("over the store", () => {
    let db: Database;
    let tx: Transactor;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ db, tx, close } = await createTestDatabase());
    });

    afterAll(async () => {
      await close();
    });

    it("re-arms each conversation's reply inside the bounds, every bound exclusive, with the same ids on a rerun", async () => {
      const store = new DrizzleAgentStore();
      const seeded = await seedConversation(tx);
      const newConversation = async () =>
        (
          await tx((trx) =>
            store.createConversation(trx, {
              userId: seeded.userId,
              profileId: seeded.profileId,
              isPrivate: true,
            }),
          )
        ).id;
      const atStop = seeded.conversationId;
      const atBound = await newConversation();
      const inside = await newConversation();
      const atCutover = await newConversation();
      const stop = new Date("2026-12-08T11:30:00Z");
      const bound = new Date(stop.getTime() - HOUR);
      const reply = (conversationId: string, id: string, createdAt: Date) => ({
        id,
        conversationId,
        role: "assistant" as const,
        content: "reply",
        lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
        outputTokens: 1,
        createdAt,
        ...seeded.stamp,
      });
      await db.insert(messages).values([
        reply(atStop, "019d0000-0000-7000-8000-0000000000e1", stop),
        reply(atBound, "019d0000-0000-7000-8000-0000000000e2", bound),
        reply(inside, "019d0000-0000-7000-8000-0000000000e3", new Date(bound.getTime() + 1)),
        // At the cutover row's time: outside the window, so it re-arms nothing.
        reply(atCutover, "019d0000-0000-7000-8000-0000000000e4", at),
      ]);
      const dispatcher = mock<Pick<Dispatcher, "emit">>();
      dispatcher.emit.mockResolvedValue(ok(undefined));
      const deps = { runInTx: tx, agentStore: store, dispatcher, idleTimeoutMs: HOUR };

      await rearmIdleTimers(deps, cutoverAt(at, stop));
      await rearmIdleTimers(deps, cutoverAt(at, stop));

      const ids = dispatcher.emit.mock.calls.map(([events]) => events.map((event) => event.id));
      const once = [
        ["response-ready-019d0000-0000-7000-8000-0000000000e1"],
        ["response-ready-019d0000-0000-7000-8000-0000000000e3"],
      ];
      expect(ids).toEqual([...once, ...once]);
    });
  });
});
