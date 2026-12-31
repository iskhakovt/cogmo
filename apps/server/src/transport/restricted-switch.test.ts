/**
 * Who may take over a conversation held under a restricted class, over the real
 * stores and the turn's own writers (design/memory.md → Beyond memory).
 */

import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { prepareTurn } from "../agent/handle-message/prepare-turn.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { TEST_MODEL } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { mockTransportStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { admitScheduledTurn, moveToClass, turnPreparation } from "../test/turn-preparation.js";
import { createConversations } from "./namespaces/conversations.js";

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

/** A conversation whose one turn ran under `spokenAs`, and the profile it could go to. */
async function spoken(spokenAs: string) {
  const prep = await turnPreparation(tx);
  await moveToClass(tx, prep, spokenAs);
  const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question");
  expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));

  const { userId } = expectDefined(
    await tx((trx) => store.getConversation(trx, prep.conversationId)),
    "conversation",
  );
  const target = expectOk(
    await tx((trx) =>
      store.createProfile(trx, {
        userId,
        name: "target",
        basePrompt: "You are a test assistant.",
        model: TEST_MODEL,
        toolSet: [],
      }),
    ),
  ).id;
  const conversations = createConversations({
    channelId: "channel",
    runInTx: tx,
    transportStore: mockTransportStore({ resolveUser: async () => ({ userId }) }),
    agentStore: store,
    owedEvents: mock<Pick<OwedEventStore, "record">>(),
    relay: mock<Pick<OwedEventRelay, "wake">>(),
    defaultProfileId: prep.stamp.profileId,
    mcpRegistry: undefined,
    compactConversation: undefined,
  });
  return {
    prep,
    userId,
    target,
    take: () => conversations.setProfile("handle", prep.conversationId, target),
    holder: async () =>
      (await tx((trx) => store.getConversation(trx, prep.conversationId)))?.profileId,
  };
}

it("keeps a conversation from an outsider once its profile left the class, not from an insider", async () => {
  const { prep, userId, target, take, holder } = await spoken("sealed");
  await tx((trx) => store.setProfileClassRestricted(trx, userId, "sealed", true));
  await moveToClass(tx, prep, "plain");

  expect((await take())._unsafeUnwrapErr()).toEqual({ code: "restricted_conversation" });
  expect(await holder()).toBe(prep.stamp.profileId);

  expectOk(await tx((trx) => store.setProfileClass(trx, target, "sealed")));
  expect(await take()).toEqual(ok(undefined));
  expect(await holder()).toBe(target);
});

it("gives an outsider a conversation held under a class that isn't restricted", async () => {
  const { target, take, holder } = await spoken("sealed");

  expect(await take()).toEqual(ok(undefined));
  expect(await holder()).toBe(target);
});
