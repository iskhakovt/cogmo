/**
 * A message that reaches a chat as its boundary hold ends: Telegram's dispatch
 * over the real stores, with the hold resolved between the dispatch's lookup
 * and its append (design/transport/sessions.md → Lifecycle).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { InboundContent } from "../agent/conversation/inbound-content.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedProfile, seedUser } from "../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../test/assertions.js";
import { mockAttachmentStore, mockTransport } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { createInboundDispatch } from "./adapters/telegram/inbound-dispatch.js";
import { createBoundary } from "./namespaces/boundary.js";
import { createSessions } from "./namespaces/sessions.js";
import { DrizzleTransportStore } from "./store/index.js";
import { inboundMessages } from "./store/schema.js";

const ADDRESS = "42";
const HANDLE = "111";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const transportStore = new DrizzleTransportStore();
const agentStore = new DrizzleAgentStore();
const owedEvents = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterAll(async () => {
  await close();
});
beforeEach(async () => {
  await truncateAll(db);
});

/** A chat whose first message is held, with the prior conversation and another of the user's. */
async function heldChat() {
  const userId = await seedUser(tx);
  const profileId = await seedProfile(tx);
  const { channelId, prior, other } = await tx(async (trx) => {
    const channel = await transportStore.createChannel(trx, {
      type: "telegram",
      credentials: {},
      identityMode: "mapped",
    });
    await transportStore.createIdentity(trx, {
      userId,
      channelId: channel.id,
      platformHandle: HANDLE,
    });
    const owner = { userId, profileId, isPrivate: true };
    return {
      channelId: channel.id,
      prior: (await agentStore.createConversation(trx, owner)).id,
      other: (await agentStore.createConversation(trx, owner)).id,
    };
  });
  const deps = {
    channelId,
    runInTx: tx,
    transportStore,
    agentStore,
    owedEvents,
    relay: { wake: async () => undefined },
    defaultProfileId: profileId,
  };
  const boundary = createBoundary({ ...deps, publisher: mock<EventPublisher>() });
  const { boundaryId } = await boundary.start({
    platformAddress: ADDRESS,
    platformUserHandle: HANDLE,
    priorConversationId: prior,
    promptMessageId: "9001",
    firstInbound: { content: "first", platformTs: new Date().toISOString() },
    timeoutMs: 30_000,
  });
  const sessions = createSessions({
    ...deps,
    attachments: mockAttachmentStore(),
    idleTimeoutMs: 3_600_000,
    sessionReceive: "routed",
  });
  return { boundary, boundaryId, sessions, prior, other };
}

type Chat = Awaited<ReturnType<typeof heldChat>>;

/** Dispatch `content`, with `meanwhile` run once the dispatch has read the open hold. */
async function dispatch(chat: Chat, content: InboundContent, meanwhile: () => Promise<void>) {
  const findActive: Chat["boundary"]["findActive"] = async (address) => {
    const pending = await chat.boundary.findActive(address);
    await meanwhile();
    return pending;
  };
  const reply = vi.fn().mockResolvedValue({ message_id: 9002 });
  const send = createInboundDispatch({
    transport: mockTransport({ ...chat.sessions, boundary: { ...chat.boundary, findActive } }),
    api: mock(),
    boundary: { promptTimeoutMs: 30_000, minUserTurns: 3 },
  });
  await send({ chat: { type: "private" }, reply }, ADDRESS, HANDLE, content, new Date());
  return { reply };
}

/** Every arrival in order, with how many `inbound/arrived` events each is owed. */
async function arrivals() {
  const rows = await db.select().from(inboundMessages).orderBy(inboundMessages.id);
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return rows.map((row) => ({
    conversationId: row.conversationId,
    content: row.content,
    wakes: due.filter((owed) => JSON.stringify(owed).includes(`inbound-arrived-${row.id}`)).length,
  }));
}

const SECOND: ReadonlyArray<{ kind: string; content: InboundContent }> = [
  { kind: "a text", content: "second" },
  {
    kind: "a photo with a caption",
    content: [
      { type: "image", path: "inbound/a.jpg", mediaType: "image/jpeg" },
      { type: "text", text: "second" },
    ],
  },
];

describe.each(SECOND)("$kind sent as a hold ends", ({ content }) => {
  it.each([
    {
      ending: "the Resume button",
      resolve: (chat: Chat) =>
        chat.boundary.resolve({
          boundaryId: chat.boundaryId,
          choice: { kind: "resume-prior" },
          reason: "user_resume",
        }),
      landsOn: (chat: Chat) => chat.prior,
    },
    {
      ending: "/resume",
      resolve: (chat: Chat) =>
        chat.boundary.resolve({
          boundaryId: chat.boundaryId,
          choice: { kind: "resume-target", conversationId: chat.other },
          reason: "user_resume_target",
        }),
      landsOn: (chat: Chat) => chat.other,
    },
    {
      ending: "the Start fresh button",
      resolve: (chat: Chat) =>
        chat.boundary.resolve({
          boundaryId: chat.boundaryId,
          choice: { kind: "fresh" },
          reason: "user_fresh",
        }),
      landsOn: () => null,
    },
    {
      ending: "its timeout",
      resolve: (chat: Chat) =>
        chat.boundary.resolve({
          boundaryId: chat.boundaryId,
          choice: { kind: "fresh" },
          reason: "waiter_timeout",
        }),
      landsOn: () => null,
    },
  ])("lands once behind the held one, by $ending", async ({ resolve, landsOn }) => {
    const chat = await heldChat();
    let resolvedTo = "";

    const { reply } = await dispatch(chat, content, async () => {
      resolvedTo = expectOk(await resolve(chat)).conversationId;
    });

    expect(await arrivals()).toEqual([
      { conversationId: resolvedTo, content: "first", wakes: 1 },
      { conversationId: resolvedTo, content, wakes: 1 },
    ]);
    const named = landsOn(chat);
    if (named === null) expect([chat.prior, chat.other]).not.toContain(resolvedTo);
    else expect(resolvedTo).toBe(named);
    expect(reply).not.toHaveBeenCalled();
  });

  it("joins the buffer while the hold is open, and lands once it ends", async () => {
    const chat = await heldChat();

    await dispatch(chat, content, async () => undefined);

    expect(await arrivals()).toEqual([]);
    const held = expectDefined(await chat.boundary.findActive(ADDRESS), "hold");
    expect(held.bufferedInbounds.map((entry) => entry.content)).toEqual(["first", content]);
    const { conversationId } = expectOk(
      await chat.boundary.resolve({
        boundaryId: chat.boundaryId,
        choice: { kind: "fresh" },
        reason: "waiter_timeout",
      }),
    );
    expect(await arrivals()).toEqual([
      { conversationId, content: "first", wakes: 1 },
      { conversationId, content, wakes: 1 },
    ]);
  });
});
