import { describe, expect, it } from "vitest";
import { turnAttemptKeys } from "./attempt-keys.js";

const TURN_ID = "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9d";
const CONVERSATION_ID = "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9e";

/** Every key an argument could carry, with content beside it that no key may take. */
const FULL = {
  turnId: TURN_ID,
  conversationId: CONVERSATION_ID,
  generation: 2,
  iteration: 3,
  position: 1,
  lease: 999,
  text: "a message the user wrote",
  reply: { text: "the reply" },
};

function keys(activityType: string, args: ReadonlyArray<unknown>, attempt: number) {
  return turnAttemptKeys({ activityType, attempt, args });
}

describe("turnAttemptKeys", () => {
  it.each([
    ["routeWake", { conversationId: CONVERSATION_ID }],
    ["admitTurn", { conversationId: CONVERSATION_ID }],
    ["notifyInCooldown", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
    ["notifyPaused", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
    ["notifyTurnFailure", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
    ["prepareTurn", { turnId: TURN_ID }],
    ["prepareStageTurn", { turnId: TURN_ID, generation: 2 }],
    ["llmIteration", { turnId: TURN_ID, iteration: 3, generation: 2, lease: 21 }],
    ["toolCall", { turnId: TURN_ID, iteration: 3, position: 1, generation: 2, lease: 21 }],
    ["completeIteration", { turnId: TURN_ID, iteration: 3, generation: 2, lease: 21 }],
    ["degradedReply", { turnId: TURN_ID, generation: 2, lease: 21 }],
    ["finishStream", { turnId: TURN_ID }],
    ["resolveReplyTargets", { turnId: TURN_ID }],
    ["persistTurn", { turnId: TURN_ID }],
    ["deliverToSession", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
    ["failDelivery", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
    ["announceReply", { turnId: TURN_ID }],
    ["loadTurnFlags", { turnId: TURN_ID }],
    ["pauseTurn", { turnId: TURN_ID, generation: 2 }],
    ["resumeTurn", { turnId: TURN_ID, generation: 2 }],
    ["failTurnAndArm", { conversationId: CONVERSATION_ID }],
    [
      "interruptTurn",
      { conversationId: CONVERSATION_ID, turnId: TURN_ID, generation: 2, lease: 29 },
    ],
    ["reportTurnFailure", { conversationId: CONVERSATION_ID }],
    ["abandonTurn", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
    ["rewakeSettlement", { conversationId: CONVERSATION_ID, turnId: TURN_ID }],
  ])("%s keeps only its own keys", (activityType, expected) => {
    expect(keys(activityType, [FULL], 1)).toStrictEqual(expected);
  });

  it("computes the lease from the generation and the attempt, never from the argument", () => {
    expect(keys("llmIteration", [{ turnId: TURN_ID, iteration: 1, generation: 0 }], 1)).toEqual({
      turnId: TURN_ID,
      iteration: 1,
      generation: 0,
      lease: 1,
    });
    expect(keys("toolCall", [{ ...FULL, generation: 50 }], 5)).toMatchObject({ lease: 505 });
    expect(keys("degradedReply", [{ turnId: TURN_ID, lease: 12 }], 2)).toStrictEqual({
      turnId: TURN_ID,
    });
  });

  it("gives interruptTurn the lease 10 × generation + 9, whatever its attempt", () => {
    for (const attempt of [1, 4, 12]) {
      expect(keys("interruptTurn", [{ ...FULL, generation: 3 }], attempt)).toMatchObject({
        lease: 39,
      });
    }
    expect(keys("interruptTurn", [{ turnId: TURN_ID }], 1)).toStrictEqual({ turnId: TURN_ID });
  });

  it("carries a key only where the argument holds it", () => {
    expect(keys("llmIteration", [{ turnId: TURN_ID }], 1)).toStrictEqual({ turnId: TURN_ID });
    expect(keys("toolCall", [{ iteration: 2, position: 0 }], 1)).toStrictEqual({
      iteration: 2,
      position: 0,
    });
    expect(
      keys("deliverToSession", [{ deliveryId: TURN_ID, conversationId: CONVERSATION_ID }], 1),
    ).toStrictEqual({ conversationId: CONVERSATION_ID });
  });

  it("drops a key whose value hasn't its key's type", () => {
    expect(
      keys(
        "toolCall",
        [
          {
            turnId: "Alice",
            conversationId: CONVERSATION_ID,
            generation: 1.5,
            iteration: -1,
            position: "3",
          },
        ],
        1,
      ),
    ).toStrictEqual({});
    expect(keys("prepareTurn", [{ turnId: TURN_ID.toUpperCase() }], 1)).toStrictEqual({});
    expect(
      keys(
        "llmIteration",
        [{ turnId: TURN_ID, iteration: 1, generation: Number.MAX_SAFE_INTEGER }],
        1,
      ),
    ).toStrictEqual({ turnId: TURN_ID, iteration: 1, generation: Number.MAX_SAFE_INTEGER });
  });

  it("gives no lease for an attempt that isn't a positive integer", () => {
    for (const attempt of [0, -1, 1.5, Number.NaN]) {
      expect(keys("llmIteration", [{ turnId: TURN_ID, generation: 1 }], attempt)).toStrictEqual({
        turnId: TURN_ID,
        generation: 1,
      });
    }
  });

  it.each([
    "emit",
    "startRun",
    "checkConversationIdle",
    "writeConversationCooldown",
    "toString",
    "constructor",
    "__proto__",
    "",
  ])("returns nothing for the non-turn activity %j", (activityType) => {
    expect(keys(activityType, [FULL], 1)).toStrictEqual({});
  });

  it.each([
    ["no argument", []],
    ["null", [null]],
    ["a string", [TURN_ID]],
    ["a number", [3]],
    ["an array", [[TURN_ID]]],
  ])("returns nothing for %s", (_label, args) => {
    expect(keys("llmIteration", args, 1)).toStrictEqual({});
  });

  it("returns nothing and does not throw when reading the argument throws", () => {
    const hostile = {
      get turnId(): string {
        throw new Error("boom");
      },
    };
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
        has() {
          throw new Error("boom");
        },
        ownKeys() {
          throw new Error("boom");
        },
        getOwnPropertyDescriptor() {
          throw new Error("boom");
        },
      },
    );
    expect(() => keys("llmIteration", [hostile], 1)).not.toThrow();
    expect(keys("llmIteration", [hostile], 1)).toStrictEqual({});
    expect(keys("toolCall", [proxy], 1)).toStrictEqual({});
  });

  it("leaves its input unchanged", () => {
    const arg = structuredClone(FULL);
    const args = Object.freeze([Object.freeze(arg)]);
    keys("toolCall", args, 2);
    expect(arg).toStrictEqual(FULL);
  });
});
