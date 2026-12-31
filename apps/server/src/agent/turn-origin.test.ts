/**
 * Whose words a turn holds, read from the rows its own writers leave
 * (design/memory.md → Whose words a turn holds).
 */

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../db/index.js";
import { expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import {
  admitScheduledTurn,
  moveToClass,
  observedOrigin,
  readOpenTurn,
  replyTo,
  turnPreparation,
} from "../test/turn-preparation.js";
import { prepareTurn } from "./handle-message/prepare-turn.js";
import type { MemoryOrigin } from "./memory-tags.js";
import { messages, turns } from "./store/schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

const SEALED: MemoryOrigin = { kind: "class", name: "sealed" };
const UNCLASSED: MemoryOrigin = { kind: "unclassed" };
const UNKNOWN: MemoryOrigin = { kind: "unknown" };

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(() => truncateAll(db));
afterAll(() => close());

/** A turn whose user row is written, by a profile of `profileClass` or of none. */
async function prepared(profileClass: string | null) {
  const prep = await turnPreparation(tx);
  if (profileClass !== null) await moveToClass(tx, prep, profileClass);
  const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question");
  expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
  return { prep, turnId };
}

describe("a turn's origin", () => {
  it.each([
    { spoken: "sealed", origin: SEALED },
    { spoken: null, origin: UNCLASSED },
  ])("is its profile's class, $spoken, before its reply and after", async ({ spoken, origin }) => {
    const { prep, turnId } = await prepared(spoken);
    expect(await observedOrigin(tx, turnId)).toEqual(origin);
    await replyTo(tx, prep, turnId);
    expect(await observedOrigin(tx, turnId)).toEqual(origin);

    await moveToClass(tx, prep, "open");

    expect(await observedOrigin(tx, turnId)).toEqual(origin);
  });

  it("is unknown when the class changed while it ran", async () => {
    const { prep, turnId } = await prepared("sealed");

    await moveToClass(tx, prep, "open");
    await replyTo(tx, prep, turnId);

    expect(await observedOrigin(tx, turnId)).toEqual(UNKNOWN);
  });

  it("is unknown when its user row is older than the record", async () => {
    const { prep, turnId } = await prepared("sealed");
    await db.update(messages).set({ origin: null });

    await replyTo(tx, prep, turnId);

    expect(await observedOrigin(tx, turnId)).toEqual(UNKNOWN);
  });

  // The user row is on the last message left, the reply on the one deleted.
  it("is unknown when its last message was deleted before it ran", async () => {
    const { prep, turnId } = await prepared("sealed");
    const { inboundIds } = await readOpenTurn(tx, turnId);
    await db
      .update(turns)
      .set({ inboundIds: [...inboundIds, randomUUID()] })
      .where(eq(turns.id, turnId));
    await moveToClass(tx, prep, "open");

    await replyTo(tx, prep, turnId);

    expect(await observedOrigin(tx, turnId)).toEqual(UNKNOWN);
  });
});
