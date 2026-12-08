import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { AgentStore } from "../store/index.js";
import { rearmIdleTimers } from "./rearm-idle-timers.js";

const HOUR = 60 * 60 * 1000;
const cutoverAt = new Date("2026-12-08T12:00:00Z");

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

    expect(await rearmIdleTimers(deps, { stop: null, cutoverAt })).toEqual(ok(0));
    expect(agentStore.listConversationsAnsweredSince).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("reads replies younger than the idle timeout at the stop", async () => {
    const { deps, agentStore } = setup([]);
    const stop = new Date("2026-12-08T11:30:00Z");

    await rearmIdleTimers(deps, { stop, cutoverAt });

    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(
      expect.anything(),
      new Date("2026-12-08T10:30:00Z"),
    );
  });

  it("caps the bound at 24 hours before the row when the stop is older than that less the timeout", async () => {
    const { deps, agentStore } = setup([]);
    // 23.5 hours before the row: less the hour-long timeout, past the 24-hour cap.
    const stop = new Date("2026-12-07T12:30:00Z");

    await rearmIdleTimers(deps, { stop, cutoverAt });

    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(
      expect.anything(),
      new Date("2026-12-07T12:00:00Z"),
    );
  });

  it("reads past the stop when it is over 24 hours before the row, so no reply qualifies", async () => {
    const { deps, agentStore } = setup([]);
    const stop = new Date("2026-12-06T12:00:00Z");

    await rearmIdleTimers(deps, { stop, cutoverAt });

    // The bound lies after the stop, and so after every row the stop bounds.
    expect(agentStore.listConversationsAnsweredSince).toHaveBeenCalledWith(
      expect.anything(),
      new Date("2026-12-07T12:00:00Z"),
    );
  });

  it("emits response/ready for each reply, one dispatcher call per reply, with the turn's id", async () => {
    const replies = [
      { conversationId: "conv-a", messageId: "msg-1" },
      { conversationId: "conv-b", messageId: "msg-2" },
    ];
    const { deps, dispatcher } = setup(replies);

    const result = await rearmIdleTimers(deps, { stop: cutoverAt, cutoverAt });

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

    await rearmIdleTimers(deps, { stop: cutoverAt, cutoverAt });
    await rearmIdleTimers(deps, { stop: cutoverAt, cutoverAt });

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

    expect(await rearmIdleTimers(deps, { stop: cutoverAt, cutoverAt })).toEqual(err(refusal));
    expect(dispatcher.emit).toHaveBeenCalledTimes(1);
  });
});
