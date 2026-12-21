import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { OwedEventSchema } from "../../temporal/owed/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { FAKE_TX, fakeRunInTx } from "../../test/factories.js";
import type { AgentStore } from "../store/index.js";
import { recordOperatorWake } from "./record-operator-wake.js";

const CONVERSATION_ID = "019d0000-0000-7000-8000-0000000000c1";
const WAKE_ID = "019d0000-0000-7000-8000-0000000000a1";
const EVENT_ID = `operator-wake-${WAKE_ID}`;

function deps(pending: ReadonlyArray<{ id: string; source: "user" | "scheduled" }>) {
  const agentStore = mock<Pick<AgentStore, "getConversation" | "listPendingInbound">>();
  agentStore.getConversation.mockResolvedValue({
    id: CONVERSATION_ID,
    userId: "u-1",
    profileId: "p-1",
    isPrivate: false,
    cooldownState: null,
    voiceMode: null,
  });
  agentStore.listPendingInbound.mockResolvedValue(pending);
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockImplementation(async (_tx, events) =>
    events.map((event) => ({
      kind: "owed" as const,
      row: {
        id: "row-1",
        eventId: event.id,
        event: OwedEventSchema.parse({ name: event.name, data: event.data }),
      },
    })),
  );
  return { runInTx: fakeRunInTx, agentStore, owedEvents };
}

const TWO_ROWS = [
  { id: "in-1", source: "user" },
  { id: "in-2", source: "scheduled" },
] as const;

describe("recordOperatorWake", () => {
  it("records one owed window wake with no trigger, under the minted id", async () => {
    const d = deps(TWO_ROWS);

    expect(
      await recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).toEqual(ok({ kind: "recorded", eventId: EVENT_ID, pendingCount: 2 }));
    expect(d.owedEvents.record).toHaveBeenCalledTimes(1);
    expect(d.owedEvents.record).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        name: "inbound/ready",
        id: EVENT_ID,
        data: { conversationId: CONVERSATION_ID, triggerInboundId: null, origin: "window" },
      }),
    ]);
  });

  it("records nothing when the conversation has no pending row", async () => {
    const d = deps([]);

    expect(
      await recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).toEqual(ok({ kind: "nothing_pending" }));
    expect(d.owedEvents.record).not.toHaveBeenCalled();
  });

  it("returns conversation_not_found and records nothing for an unknown conversation", async () => {
    const d = deps(TWO_ROWS);
    d.agentStore.getConversation.mockResolvedValue(undefined);

    expect(
      await recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).toEqual(err({ kind: "conversation_not_found" }));
    expect(d.owedEvents.record).not.toHaveBeenCalled();
  });

  it("records the same event id on every attempt of a retried transaction", async () => {
    // A transactor that runs the body twice, as a serialization retry does.
    const retrying: Transactor = async (cb) => {
      await cb(FAKE_TX);
      return cb(FAKE_TX);
    };
    const d = { ...deps(TWO_ROWS), runInTx: retrying };

    expect(
      await recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).toEqual(ok({ kind: "recorded", eventId: EVENT_ID, pendingCount: 2 }));
    const ids = d.owedEvents.record.mock.calls.map(([, events]) => events.map((e) => e.id));
    expect(ids).toEqual([[EVENT_ID], [EVENT_ID]]);
  });

  it("throws when the store reports the fresh id as recorded before and refused", async () => {
    const d = deps(TWO_ROWS);
    d.owedEvents.record.mockResolvedValue([
      { kind: "refused", eventId: EVENT_ID, reason: "invalid_event" },
    ]);

    await expect(
      recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).rejects.toThrow(/recorded before and refused/);
  });

  it("throws when the store returns no outcome for the event", async () => {
    const d = deps(TWO_ROWS);
    d.owedEvents.record.mockResolvedValue([]);

    await expect(
      recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).rejects.toThrow(`operator wake: no outcome for ${EVENT_ID}`);
  });

  it("propagates a store failure", async () => {
    const d = deps(TWO_ROWS);
    d.owedEvents.record.mockRejectedValue(new Error("connection reset"));

    await expect(
      recordOperatorWake(d, { conversationId: CONVERSATION_ID, wakeId: WAKE_ID }),
    ).rejects.toThrow("connection reset");
  });
});
