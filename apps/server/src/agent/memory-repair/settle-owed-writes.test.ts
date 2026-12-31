import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { TurnExtraction } from "../evolution/observation/turn-extraction.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turnObservations } from "../store/schema.js";
import { settleOwedWrites } from "./settle-owed-writes.js";

const store = new DrizzleAgentStore();
let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(() => truncateAll(db));
afterAll(() => close());

type Status = "extracted" | "held_extracted" | "applied" | "pending";

async function turn(conversationId: string, profileId: string, status: Status): Promise<string> {
  const turnCursor = randomUUID();
  const extraction: TurnExtraction = {
    phase: "memories",
    runId: "run",
    profileId,
    seesUserRules: true,
    items: [],
    dropped: { noEvidence: 0 },
  };
  await db.insert(turnObservations).values({
    conversationId,
    turnCursor,
    turnKind: "chat",
    phase: "memories",
    status,
    attempts: 0,
    updatedAt: new Date(),
    ...(status !== "pending" && { extraction }),
  });
  return turnCursor;
}

async function statuses(): Promise<Record<string, string>> {
  const rows = await db.select().from(turnObservations);
  return Object.fromEntries(rows.map((r) => [r.turnCursor, r.status]));
}

describe("settleOwedWrites", () => {
  it("ends the user's turns and staged rows whose documents the bank holds, and no others", async () => {
    const mine = await seedConversation(tx);
    const other = await seedOther();
    const of = (status: Status) => turn(mine.conversationId, mine.profileId, status);
    const [extracted, held, pending, notStored] = [
      await of("extracted"),
      await of("held_extracted"),
      await of("pending"),
      await of("extracted"),
    ];
    const theirs = await turn(other.conversationId, other.profileId, "extracted");
    const stage = (content: string) =>
      tx((trx) =>
        store.stagePendingMemory(trx, {
          userId: mine.userId,
          profileId: null,
          origin: { kind: "unclassed" },
          content,
          source: "live_retain",
        }),
      );
    const stored = await stage("stored");
    await stage("not stored");

    const done = await settleOwedWrites(
      { runInTx: tx, store },
      {
        userId: mine.userId,
        documentIds: [
          `observer:turn:${extracted}:0`,
          `observer:turn:${extracted}:1`,
          `observer:turn:${held}:0`,
          `observer:turn:${pending}:0`,
          `observer:turn:${theirs}:0`,
          stored.id,
          "written by hand",
        ],
      },
    );

    expect(done).toEqual({ turns: 2, staged: 1 });
    expect(await statuses()).toEqual({
      [extracted]: "applied",
      [held]: "applied",
      [pending]: "pending",
      [notStored]: "extracted",
      [theirs]: "extracted",
    });
    const waiting = await tx((trx) => store.getPendingMemories(trx, mine.userId));
    expect(waiting.map((r) => r.content)).toEqual(["not stored"]);
  });

  /** A conversation of another user, on a profile of theirs. */
  async function seedOther() {
    return tx(async (trx) => {
      const { id: userId } = await store.createUser(trx);
      const profile = (
        await store.createProfile(trx, {
          userId,
          name: "theirs",
          basePrompt: "",
          model: "m",
          toolSet: [],
        })
      )._unsafeUnwrap();
      const { id: conversationId } = await store.createConversation(trx, {
        userId,
        profileId: profile.id,
        isPrivate: true,
      });
      return { conversationId, profileId: profile.id };
    });
  }
});
