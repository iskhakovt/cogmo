/**
 * Which profile's turn is told of a scheduled skill's result, over the real
 * stores, the profile switch and the turn's own preparation
 * (design/memory.md → Beyond memory).
 */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { loadUnshownSkillResults } from "../agent/conversation/load-unshown-skill-results.js";
import { prepareTurn } from "../agent/handle-message/prepare-turn.js";
import { DrizzleAgentStore, type NoticeOutcome } from "../agent/store/index.js";
import { notices, profiles } from "../agent/store/schema.js";
import { SKILL_RESULTS_HEADER, SKILL_RESULTS_SHOWN } from "../agent/turn-context.js";
import type { Database, Transactor } from "../db/index.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { seedUser, TEST_MODEL } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { mockTransportStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { seedSkillResult } from "../test/skill-run-fixtures.js";
import {
  admitScheduledTurn,
  completeWithReply,
  moveToClass,
  turnPreparation,
} from "../test/turn-preparation.js";
import { createConversations } from "./namespaces/conversations.js";

const RESULT = "the rate is 1.09";
const SENT: NoticeOutcome = { status: "sent" };

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

/** A conversation on a profile of the restricted class `sealed`, and another profile, of no class. */
async function setup() {
  const prep = await turnPreparation(tx);
  await moveToClass(tx, prep, "sealed");
  const { userId } = expectDefined(
    await tx((trx) => store.getConversation(trx, prep.conversationId)),
    "conversation",
  );
  await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", true));
  const own = prep.stamp.profileId;
  const profile = (name: string, owner: string) =>
    tx(async (trx) => {
      const created = await store.createProfile(trx, {
        userId: owner,
        name,
        basePrompt: "You are a test assistant.",
        model: TEST_MODEL,
        toolSet: [],
      });
      return expectOk(created).id;
    });
  const other = await profile("other", userId);
  const conversations = createConversations({
    channelId: "channel",
    runInTx: tx,
    transportStore: mockTransportStore({ resolveUser: async () => ({ userId }) }),
    agentStore: store,
    owedEvents: mock<Pick<OwedEventStore, "record">>(),
    relay: mock<Pick<OwedEventRelay, "wake">>(),
    defaultProfileId: own,
    mcpRegistry: undefined,
    compactConversation: undefined,
  });
  let current = own;
  return {
    userId,
    conversationId: prep.conversationId,
    own,
    other,
    profile,
    place: (text: string, profileId: string, outcome: NoticeOutcome | null = SENT) =>
      seedSkillResult(tx, {
        profileId,
        conversationId: prep.conversationId,
        text,
        outcome,
      }),
    async switchTo(profileId: string) {
      expectOk(await conversations.setProfile("handle", prep.conversationId, profileId));
      current = profileId;
    },
    /** The context the conversation's next turn leads with; the turn is answered. */
    async nextTurn(): Promise<string> {
      const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question");
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
      const context = await tx((trx) =>
        store.getTurnContext(trx, expectDefined(turn.userMessageId, "user row")),
      );
      const stamp = { ...prep.stamp, profileId: current };
      await completeWithReply(tx, { ...prep, stamp }, turnId, "the reply");
      return expectDefined(context, "turn context").rendered;
    },
  };
}

describe("a scheduled skill's result", () => {
  it("waits for a profile cleared for its class, which is told once", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);

    await switchTo(other);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);

    await switchTo(own);
    expect(await nextTurn()).toContain(RESULT);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);
  });

  it("is told to another profile whose scope lists its class", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);
    await db
      .update(profiles)
      .set({
        memoryScope: {
          compartments: ["work"],
          trust: ["first-party"],
          profileClasses: ["sealed"],
        },
      })
      .where(eq(profiles.id, other));

    await switchTo(other);

    expect(await nextTurn()).toContain(RESULT);
  });

  it("is neither counted nor marked told beside those a profile is told", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);
    for (let i = 0; i <= SKILL_RESULTS_SHOWN; i++) await place(`open ${i};`, other);

    await switchTo(other);
    const told = await nextTurn();
    expect(told).toContain("1 earlier ones aren't shown here.");
    expect(told).not.toContain(RESULT);

    await switchTo(own);
    const later = await nextTurn();
    expect(later).toContain(RESULT);
    expect(later).not.toContain("open 0;");
  });

  it("counts as of a restricted class when its class can't be told", async () => {
    const { own, other, profile, place, switchTo, nextTurn } = await setup();
    // Another user's classes say nothing about this user's.
    await place(RESULT, await profile("elsewhere", await seedUser(tx)));

    await switchTo(other);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);

    await switchTo(own);
    expect(await nextTurn()).toContain(RESULT);
  });

  it("keeps the class it was written under when its profile leaves it", async () => {
    const { own, other, place, switchTo, nextTurn } = await setup();
    await place(RESULT, own);
    await db.update(profiles).set({ profileClass: null }).where(eq(profiles.id, own));

    await switchTo(other);
    expect(await nextTurn()).not.toContain(SKILL_RESULTS_HEADER);

    await place("the later rate", own);
    const told = await nextTurn();
    expect(told).toContain("the later rate");
    expect(told).not.toContain(RESULT);
  });

  it("is judged by the rules in force when it is read", async () => {
    const { userId, conversationId, own, other, place } = await setup();
    await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", false));
    const id = await place(RESULT, own, null);
    // The class closes, and then the send ends, as soon as the read's first transaction has.
    const closing: Transactor = async (cb) => {
      const read = await tx(cb);
      await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", true));
      await db.update(notices).set(SENT).where(eq(notices.id, id));
      return read;
    };

    const unshown = await loadUnshownSkillResults(
      { runInTx: closing, agentStore: store },
      {
        conversationId,
        userId,
        turnRowId: id,
        profileId: other,
        profile: await tx((trx) => store.getProfile(trx, other)),
      },
    );

    expect(unshown).toEqual({ latest: [], older: [] });
  });

  it("of a private profile is told to that profile alone", async () => {
    const { own, other, place, nextTurn } = await setup();
    await place(RESULT, other);
    await place("the other rate", own);
    await db.update(profiles).set({ private: true }).where(eq(profiles.id, other));

    const told = await nextTurn();

    expect(told).toContain("the other rate");
    expect(told).not.toContain(RESULT);
  });

  it("of a private profile is told to that profile", async () => {
    const { own, place, nextTurn } = await setup();
    await place(RESULT, own);
    await db.update(profiles).set({ private: true }).where(eq(profiles.id, own));

    expect(await nextTurn()).toContain(RESULT);
  });
});
