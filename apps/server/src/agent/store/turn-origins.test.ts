import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { messages, turnOrigins, turns } from "./schema.js";
import { DrizzleTurnOriginStore } from "./turn-origins.js";

const SEALED: MemoryOrigin = { kind: "class", name: "sealed" };
const UNCLASSED: MemoryOrigin = { kind: "unclassed" };
const UNKNOWN: MemoryOrigin = { kind: "unknown" };

const store = new DrizzleTurnOriginStore();
let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(() => truncateAll(db));
afterAll(() => close());

type Seeded = Awaited<ReturnType<typeof seedConversation>>;

/** A turn whose user row is on a fresh cursor, and its reply on `reply` where a later inbound was deleted. */
async function turn({ conversationId, stamp }: Seeded, reply?: string) {
  const cursor = randomUUID();
  const [row] = await db
    .insert(messages)
    .values({
      ...stamp,
      conversationId,
      role: "user",
      content: "hello",
      lastInboundMessageId: cursor,
      outputTokens: -1,
    })
    .returning({ id: messages.id });
  const userMessageId = expectDefined(row, "row").id;
  const [admitted] = await db
    .insert(turns)
    .values({
      executionKey: `turn-${cursor}`,
      conversationId,
      status: "failed",
      failureKind: "internal",
      batchSource: "user",
      inboundIds: [cursor, ...(reply === undefined ? [] : [reply])],
      deferredIds: [],
      settlementWake: "none",
      userMessageId,
      pauses: 0,
    })
    .returning({ id: turns.id });
  return { conversationId, cursor, userMessageId, turnId: expectDefined(admitted, "turn").id };
}

describe("DrizzleTurnOriginStore", () => {
  it.each([
    { recorded: "a class", origins: [SEALED], read: SEALED },
    { recorded: "unclassed", origins: [UNCLASSED], read: UNCLASSED },
    { recorded: "unknown", origins: [UNKNOWN], read: UNKNOWN },
    { recorded: "nothing", origins: [], read: UNKNOWN },
    { recorded: "a class twice", origins: [SEALED, SEALED], read: SEALED },
    { recorded: "unclassed twice", origins: [UNCLASSED, UNCLASSED], read: UNCLASSED },
    { recorded: "a class, then none", origins: [SEALED, UNCLASSED], read: UNKNOWN },
    {
      recorded: "two classes",
      origins: [SEALED, { kind: "class" as const, name: "open" }],
      read: UNKNOWN,
    },
  ])("reads a turn that recorded $recorded as $read.kind", async ({ origins, read }) => {
    const conversation = await seedConversation(tx);
    const { conversationId, cursor, userMessageId, turnId } = await turn(conversation);
    const other = await turn(conversation);
    await tx((trx) => store.recordTurnOrigin(trx, other.turnId, { kind: "class", name: "other" }));

    for (const origin of origins) {
      await tx((trx) => store.recordTurnOrigin(trx, turnId, origin));
    }

    const absent = randomUUID();
    const byCursor = await tx((trx) => store.getTurnOrigins(trx, conversationId, [cursor, absent]));
    expect(byCursor).toEqual(
      new Map([
        [cursor, read],
        [absent, UNKNOWN],
      ]),
    );
    expect(await tx((trx) => store.getTurnOriginByMessage(trx, userMessageId))).toEqual(read);
  });

  it("labels a reply on a later cursor with its own turn, not with one that failed there", async () => {
    const conversation = await seedConversation(tx);
    const failed = await turn(conversation);
    const next = await turn(conversation, failed.cursor);
    await tx((trx) => store.recordTurnOrigin(trx, failed.turnId, UNCLASSED));

    await tx((trx) => store.recordTurnOrigin(trx, next.turnId, SEALED));

    const origins = await tx((trx) =>
      store.getTurnOrigins(trx, conversation.conversationId, [next.cursor, failed.cursor]),
    );
    expect(origins).toEqual(
      new Map<string, MemoryOrigin>([
        [next.cursor, SEALED],
        [failed.cursor, UNKNOWN],
      ]),
    );
  });

  it.each([
    { where: "its reply's cursor", deleted: true },
    { where: "its own cursor", deleted: false },
  ])("has no origin for $where when an older message there has none", async ({ deleted }) => {
    const conversation = await seedConversation(tx);
    const legacy = await turn(conversation);
    const next = await turn(conversation, deleted ? legacy.cursor : undefined);
    if (!deleted) {
      await db
        .update(messages)
        .set({ lastInboundMessageId: legacy.cursor })
        .where(eq(messages.id, next.userMessageId));
      await db
        .update(turns)
        .set({ inboundIds: [legacy.cursor] })
        .where(eq(turns.id, next.turnId));
    }

    await tx((trx) => store.recordTurnOrigin(trx, next.turnId, UNCLASSED));
    await tx((trx) => store.confirmTurnOrigin(trx, next.turnId, UNCLASSED));

    const origins = await tx((trx) =>
      store.getTurnOrigins(trx, conversation.conversationId, [legacy.cursor, next.cursor]),
    );
    expect(origins.get(legacy.cursor)).toEqual(UNKNOWN);
    if (deleted) expect(origins.get(next.cursor)).toEqual(UNCLASSED);
  });

  it.each([
    { recorded: "the same origin", origins: [SEALED], read: SEALED },
    { recorded: "another", origins: [UNCLASSED], read: UNKNOWN },
    // Its user row is older than the record.
    { recorded: "none", origins: [], read: UNKNOWN },
    { recorded: "none, now unknown", origins: [], now: UNKNOWN, read: UNKNOWN },
  ])("confirms a turn that recorded $recorded as $read.kind", async ({ origins, now, read }) => {
    const { turnId, userMessageId } = await turn(await seedConversation(tx));
    for (const origin of origins) {
      await tx((trx) => store.recordTurnOrigin(trx, turnId, origin));
    }

    await tx((trx) => store.confirmTurnOrigin(trx, turnId, now ?? SEALED));
    await tx((trx) => store.confirmTurnOrigin(trx, turnId, now ?? SEALED));

    expect(await tx((trx) => store.getTurnOriginByMessage(trx, userMessageId))).toEqual(read);
  });

  it("refuses a class without its name, and a name on anything else", async () => {
    const { conversationId, cursor } = await turn(await seedConversation(tx));
    const row = { conversationId, turnCursor: cursor };
    const violation = { cause: { message: expect.stringMatching(/chk_turn_origins_class/) } };
    await expect(db.insert(turnOrigins).values({ ...row, origin: "class" })).rejects.toMatchObject(
      violation,
    );
    await expect(
      db.insert(turnOrigins).values({ ...row, origin: "unknown", profileClass: "open" }),
    ).rejects.toMatchObject(violation);
  });
});
