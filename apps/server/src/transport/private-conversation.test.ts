/**
 * Who may read, name and resume a conversation, over the real stores
 * (design/transport/sessions.md → Aliases).
 */

import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { seedConversation, seedUser } from "../test/agent-store-fixtures.js";
import { expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { AttachmentStore } from "./attachment-store.js";
import { createConversations } from "./namespaces/conversations.js";
import { createSessions } from "./namespaces/sessions.js";
import { DrizzleTransportStore } from "./store/index.js";

const agentStore = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

/** The owner's private and group conversations, a message in each, and a stranger on the channel. */
async function seed() {
  const { userId, profileId, conversationId: privateId, stamp } = await seedConversation(tx);
  const strangerId = await seedUser(tx);
  const { channelId, groupId } = await tx(async (trx) => {
    const channel = await transportStore.createChannel(trx, {
      type: "direct",
      credentials: {},
      identityMode: "mapped",
    });
    await transportStore.createIdentity(trx, {
      channelId: channel.id,
      userId,
      platformHandle: "owner",
    });
    await transportStore.createIdentity(trx, {
      channelId: channel.id,
      userId: strangerId,
      platformHandle: "stranger",
    });
    const group = await agentStore.createConversation(trx, {
      userId,
      profileId,
      isPrivate: false,
    });
    for (const conversationId of [privateId, group.id]) {
      await agentStore.insertMessage(trx, {
        ...stamp,
        conversationId,
        role: "assistant",
        content: "hello",
        lastInboundMessageId: crypto.randomUUID(),
        firstInboundMessageId: null,
      });
    }
    return { channelId: channel.id, groupId: group.id };
  });
  const deps = {
    channelId,
    runInTx: tx,
    transportStore,
    agentStore,
    defaultProfileId: profileId,
    owedEvents: mock<OwedEventStore>(),
    relay: mock<OwedEventRelay>(),
  };
  return {
    privateId,
    groupId,
    userId,
    strangerId,
    channelId,
    conversations: createConversations({
      ...deps,
      mcpRegistry: undefined,
      compactConversation: undefined,
    }),
    sessions: createSessions({
      ...deps,
      attachments: mock<AttachmentStore>(),
      idleTimeoutMs: 0,
      sessionReceive: "routed",
    }),
  };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

const ADDRESS = "chat-1";
const NOTHING = { ownersAlias: undefined, strangersAlias: undefined, chatIsOn: undefined };

const USES = [
  {
    use: "history",
    run: (s: Seeded, handle: string, id: string) => s.conversations.getMessages(handle, id),
    owner: () => [expect.objectContaining({ role: "assistant", text: "hello" })],
    wrote: () => ({}),
    group: "history of a non-private conversation stays in its own thread",
  },
  {
    use: "alias",
    run: (s: Seeded, handle: string, id: string) => s.conversations.setAlias(handle, id, "work"),
    owner: () => undefined,
    wrote: () => ({ ownersAlias: "work" }),
    group: "aliases are not allowed on non-private conversations",
  },
  {
    use: "resume",
    run: (s: Seeded, handle: string, id: string) =>
      s.sessions.resumeConversation(ADDRESS, handle, { conversationId: id }),
    owner: (s: Seeded) => expect.objectContaining({ conversationId: s.privateId }),
    wrote: (s: Seeded) => ({ chatIsOn: s.privateId }),
    group: "cannot resume non-private conversation",
  },
];

describe.each(USES)("$use of a conversation", ({ run, owner, wrote, group }) => {
  let s: Seeded;
  beforeEach(async () => {
    s = await seed();
  });

  /** What alias and resume write: each user's name for the conversation, and what the chat is on. */
  function written(conversationId: string) {
    return tx(async (trx) => ({
      ownersAlias: await agentStore.getAliasForConversation(trx, s.userId, conversationId),
      strangersAlias: await agentStore.getAliasForConversation(trx, s.strangerId, conversationId),
      chatIsOn: (await transportStore.resolveSession(trx, s.channelId, ADDRESS))?.conversationId,
    }));
  }

  it("is the owner's when it is private", async () => {
    expect(expectOk<unknown, unknown>(await run(s, "owner", s.privateId))).toEqual(owner(s));
    expect(await written(s.privateId)).toEqual({ ...NOTHING, ...wrote(s) });
  });

  it("is refused to a stranger, private or not", async () => {
    for (const id of [s.privateId, s.groupId]) {
      expect(await run(s, "stranger", id)).toEqual(
        err({ code: "access_denied", reason: "conversation not owned by caller" }),
      );
      expect(await written(id)).toEqual(NOTHING);
    }
  });

  it("is refused to its owner when it is a group's", async () => {
    expect(await run(s, "owner", s.groupId)).toEqual(err({ code: "access_denied", reason: group }));
    expect(await written(s.groupId)).toEqual(NOTHING);
  });

  it("reports one that does not exist", async () => {
    expect(await run(s, "owner", crypto.randomUUID())).toEqual(
      err({ code: "conversation_not_found" }),
    );
  });
});
