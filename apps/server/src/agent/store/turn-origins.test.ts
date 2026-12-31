import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { MemoryOrigin } from "../memory-tags.js";
import { messages, turnOrigins } from "./schema.js";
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

/** A user row on a fresh cursor. */
async function turn({ conversationId, stamp }: Seeded) {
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
  return { conversationId, cursor, userMessageId: expectDefined(row, "row").id };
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
    const { conversationId, cursor, userMessageId } = await turn(conversation);
    const other = await turn(conversation);
    await tx((trx) =>
      store.recordTurnOrigin(trx, other.userMessageId, { kind: "class", name: "other" }),
    );

    for (const origin of origins) {
      await tx((trx) => store.recordTurnOrigin(trx, userMessageId, origin));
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
