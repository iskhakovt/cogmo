/**
 * Admission over real stores (design/turn-batching.md → Testing): what a wake
 * admits, defers or skips given the rows and turns Postgres holds.
 */

import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { fakeDurable } from "../../test/fake-durable.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, turns } from "../store/schema.js";
import type { Wake } from "../turn/admit-wake.js";
import { type AdmitTurnArgs, admitTurn } from "./admit-turn.js";

const IdRowsSchema = z.object({ rows: z.array(z.object({ id: z.string() })) });

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const agentStore = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

type Seeded = Awaited<ReturnType<typeof seedConversation>>;

/** Fresh ids in allocation order, as sequences hand them to concurrent inserts. */
async function allocate(count: number): Promise<string[]> {
  const { rows } = IdRowsSchema.parse(
    await db.execute(sql`SELECT uuidv7()::text AS id FROM generate_series(1, ${count})`),
  );
  return rows.map((row) => row.id).sort();
}

/** A pending chat inbound; a `user` one arrives on a session. */
async function inbound(
  conv: Seeded,
  source: "user" | "scheduled" | "pipeline",
  id?: string,
): Promise<string> {
  const session =
    source === "user"
      ? IdRowsSchema.parse(
          await db.execute(sql`
            WITH ch AS (
              INSERT INTO channels (type, credentials, identity_mode)
              VALUES ('web', '{}', 'fixed')
              ON CONFLICT DO NOTHING RETURNING id
            )
            INSERT INTO channel_sessions (channel_id, platform_address, conversation_id, status, receive)
            SELECT id, gen_random_uuid()::text, ${conv.conversationId}, 'active', 'routed'
            FROM (SELECT id FROM ch UNION ALL SELECT id FROM channels) AS c LIMIT 1
            RETURNING id::text
          `),
        ).rows[0]?.id
      : undefined;
  const [row] = await db
    .insert(inboundMessages)
    .values({
      ...(id !== undefined && { id }),
      source,
      batchStatus: source === "pipeline" ? "exempt" : "pending",
      ...(session === undefined
        ? { idempotencyKey: `${source}:${crypto.randomUUID()}` }
        : { channelSessionId: session }),
      conversationId: conv.conversationId,
      content: `from ${source}`,
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  if (row === undefined) throw new Error("no inbound row");
  return row.id;
}

/**
 * A turn that answered `ids` with a reply on their greatest id: its turn row,
 * its rows `answered`, and the user and assistant rows a reply leaves.
 */
async function answered(conv: Seeded, ids: ReadonlyArray<string>): Promise<void> {
  const cursor = expectDefined([...ids].sort().at(-1), "cursor");
  const write = (role: "user" | "assistant") =>
    tx((trx) =>
      agentStore.insertMessage(trx, {
        conversationId: conv.conversationId,
        role,
        content: role,
        profileId: conv.profileId,
        model: "test-model",
        lastInboundMessageId: cursor,
        firstInboundMessageId: null,
      }),
    );
  const user = await write("user");
  const reply = await write("assistant");
  const [turn] = await db
    .insert(turns)
    .values({
      executionKey: `inngest:answered-${cursor}`,
      conversationId: conv.conversationId,
      status: "completed",
      batchSource: "scheduled",
      inboundIds: [...ids],
      deferredIds: [],
      settlementWake: "none",
      probedCooldownEpoch: null,
      userMessageId: user.id,
      replyMessageId: reply.id,
    })
    .returning({ id: turns.id });
  if (turn === undefined) throw new Error("no turn row");
  for (const id of ids) {
    await db
      .update(inboundMessages)
      .set({ batchStatus: "answered", turnId: turn.id })
      .where(eq(inboundMessages.id, id));
  }
}

/** Complete the open turn `turnId` with a user row and a reply, as persist does. */
async function settle(conv: Seeded, turnId: string): Promise<void> {
  const write = (role: "user" | "assistant") =>
    tx((trx) =>
      agentStore.insertMessage(trx, {
        conversationId: conv.conversationId,
        role,
        content: role,
        profileId: conv.profileId,
        model: "test-model",
        lastInboundMessageId: turnId,
        firstInboundMessageId: null,
      }),
    );
  const user = await write("user");
  const reply = await write("assistant");
  await tx(async (trx) => {
    await agentStore.setTurnUserMessage(trx, turnId, user.id);
    const locked = await agentStore.lockConversationForTurn(trx, conv.conversationId);
    if (locked === undefined) throw new Error("no conversation");
    await agentStore.completeTurn(trx, locked, turnId, reply.id);
  });
}

function deps() {
  return { runInTx: tx, agentStore, deliveryRouter: mock<DeliveryRouter>() };
}

/** Run `runId`'s admission for a wake; a window wake triggered by `trigger` unless `wake` says otherwise. */
function wake(conv: Seeded, runId: string, trigger: string | null, over?: Wake): AdmitTurnArgs {
  return {
    conversationId: conv.conversationId,
    executionKey: `inngest:${runId}`,
    wake: over ?? { origin: "window", triggerInboundId: trigger },
    turnLogger: logger,
  };
}

function ids(admission: Awaited<ReturnType<typeof admitTurn>>): string[] {
  assertKind(admission, "admitted");
  return admission.inboundMessages.map((row) => row.id);
}

describe("admitTurn over the batch", () => {
  it("admits a lower-id row that committed after a later row's turn answered", async () => {
    const conv = await seedConversation(tx);
    const [early, late] = await allocate(2);
    if (early === undefined || late === undefined) throw new Error("no ids");
    await inbound(conv, "scheduled", late);
    await answered(conv, [late]);
    // The row allocated first commits last.
    await inbound(conv, "scheduled", early);
    // A pipeline row is no chat row.
    await inbound(conv, "pipeline");

    const admission = await admitTurn(fakeDurable(), deps(), wake(conv, "run-2", early));

    expect(ids(admission)).toEqual([early]);
  });

  it("admits one source class per batch, the oldest row's", async () => {
    const conv = await seedConversation(tx);
    const user = await inbound(conv, "user");
    const fire = await inbound(conv, "scheduled");

    const admission = await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", fire));

    expect(ids(admission)).toEqual([user]);
    const [turn] = await db.select().from(turns);
    expect(turn).toMatchObject({ batchSource: "user", inboundIds: [user], deferredIds: [fire] });
  });

  it("admits no row twice: a second wake over the claimed row finds none, and one with a new row defers", async () => {
    const conv = await seedConversation(tx);
    const row = await inbound(conv, "scheduled");
    expect(ids(await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", row)))).toEqual([row]);

    // A failed run's retry or a re-fire over the same inbound, before any reply.
    expect(await admitTurn(fakeDurable(), deps(), wake(conv, "run-2", row))).toEqual({
      kind: "skipped",
      reason: "none",
    });

    const next = await inbound(conv, "scheduled");
    expect(await admitTurn(fakeDurable(), deps(), wake(conv, "run-3", next))).toEqual({
      kind: "skipped",
      reason: "deferred",
    });
    const [open] = await db.select().from(turns);
    expect(open).toMatchObject({ status: "open", inboundIds: [row], deferredIds: [next] });
  });

  it("returns the recorded rows when the admission re-runs after a lost result", async () => {
    const conv = await seedConversation(tx);
    const first = await inbound(conv, "scheduled");
    await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", first));
    await inbound(conv, "scheduled");

    const replayed = await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", first));

    expect(ids(replayed)).toEqual([first]);
  });

  it("sends no cooldown notice to a fire's wake that authorises an older user row", async () => {
    const conv = await seedConversation(tx);
    await inbound(conv, "user");
    const fire = await inbound(conv, "scheduled");
    await db
      .update(conversations)
      .set({
        cooldownState: {
          lastErroredAt: new Date().toISOString(),
          cooldownSeconds: 3600,
          consecutiveFailures: 7,
        },
      })
      .where(eq(conversations.id, conv.conversationId));
    const d = deps();

    const admission = await admitTurn(fakeDurable(), d, wake(conv, "run-1", fire));

    expect(admission).toEqual({ kind: "skipped", reason: "cooldown" });
    expect(d.deliveryRouter.notifyConversation).not.toHaveBeenCalled();
  });

  it("admits a maxwait wake's rows while its inbound is pending, and is stale once a turn took it", async () => {
    const conv = await seedConversation(tx);
    const row = await inbound(conv, "scheduled");
    const maxwait = { origin: "maxwait", triggerInboundId: row } as const;
    expect(ids(await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", row, maxwait)))).toEqual([
      row,
    ]);

    await inbound(conv, "scheduled");

    expect(await admitTurn(fakeDurable(), deps(), wake(conv, "run-2", row, maxwait))).toEqual({
      kind: "skipped",
      reason: "stale",
    });
  });

  it("admits a settled turn's deferred rows once, and leaves a later row to its own wake", async () => {
    const conv = await seedConversation(tx);
    const first = await inbound(conv, "scheduled");
    ids(await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", first)));
    const deferred = await inbound(conv, "scheduled");
    await admitTurn(fakeDurable(), deps(), wake(conv, "run-2", deferred));
    const [open] = await db.select().from(turns);
    if (open === undefined) throw new Error("no open turn");
    await settle(conv, open.id);
    const later = await inbound(conv, "scheduled");
    const settlement = { origin: "settlement", turnId: open.id } as const;

    const admitted = await admitTurn(fakeDurable(), deps(), wake(conv, "run-3", null, settlement));
    expect(ids(admitted)).toEqual([deferred]);

    // A duplicate delivery: its Consume reads `stale`.
    expect(await admitTurn(fakeDurable(), deps(), wake(conv, "run-4", null, settlement))).toEqual({
      kind: "skipped",
      reason: "none",
    });
    expect(later).toBeDefined();
  });

  it("drains a second source class after a Complete", async () => {
    const conv = await seedConversation(tx);
    const user = await inbound(conv, "user");
    const fire = await inbound(conv, "scheduled");
    ids(await admitTurn(fakeDurable(), deps(), wake(conv, "run-1", user)));
    const [open] = await db.select().from(turns);
    if (open === undefined) throw new Error("no open turn");
    await settle(conv, open.id);

    const second = await admitTurn(
      fakeDurable(),
      deps(),
      wake(conv, "run-2", null, { origin: "settlement", turnId: open.id }),
    );

    expect(ids(second)).toEqual([fire]);
    assertKind(second, "admitted");
    expect(second.turn.batchSource).toBe("scheduled");
  });
});
