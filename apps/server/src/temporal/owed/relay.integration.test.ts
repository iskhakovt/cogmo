/**
 * The owed-event relay on the real driver and the dev server: an event owed
 * while the publisher fails reaches its Temporal consumer once after it
 * recovers, with a second loop woken alongside; the keyed insert and a
 * concurrent settle's `40001` on postgres-js.
 */

import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, transactor } from "../../db/index.js";
import { findPgErrorByCode } from "../../db/pg-errors.js";
import * as schema from "../../db/schemas.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import type { BoundaryActivities } from "../../transport/boundary/activities.js";
import { boundaryFunctions } from "../../transport/boundary/functions.js";
import type { DefinedEvent, EventPublisher } from "../event-publisher.js";
import { type BoundaryResolvedData, buildBoundaryResolvedEvent } from "../events.js";
import { FLOW_CAPS } from "../flow/dispatcher.js";
import { createPublisher } from "../publisher.js";
import { DrizzleOwedEventStore } from "../store/index.js";
import { type FlowHarness, startFlowHarness, until } from "../test/harness.js";
import { OWED_RELAY_BOUNDS, type OwedEventRelay, startOwedEventRelay } from "./relay.js";

let flow: FlowHarness;
let sql: ReturnType<typeof postgres>;
let db: Database;
let tx: ReturnType<typeof transactor>;
const store = new DrizzleOwedEventStore();
const edits: BoundaryResolvedData[] = [];
const relays: OwedEventRelay[] = [];

const activities: BoundaryActivities = {
  resolveBoundaryAsFresh: async () => ({ ok: false, error: { kind: "boundary_not_found" } }),
  listExpiredBoundaries: async () => [],
  editBoundaryPrompt: async (event) => {
    edits.push(event);
    return { kind: "performed", action: "edit_boundary_prompt", outcome: "edited" };
  },
};

beforeAll(async () => {
  flow = await startFlowHarness(boundaryFunctions(), FLOW_CAPS, { activities: { ...activities } });
  sql = postgres(fileDatabaseUrl(), { max: 4 });
  db = drizzle(sql, { schema });
  tx = transactor(db);
});

afterAll(async () => {
  await Promise.all(relays.map((relay) => relay.stop()));
  await sql?.end();
  await flow?.close();
});

function resolved(boundaryId: string) {
  return buildBoundaryResolvedEvent({
    boundaryId,
    channelId: "tg-ch",
    channelSessionId: "session-1",
    promptMessageId: "9001",
    resolvedConversationId: `conv-${boundaryId}`,
    reason: "user_fresh",
    drainedInboundCount: 1,
  });
}

async function pendingIds(): Promise<string[]> {
  const due = await tx((trx) => store.listDue(trx, { afterId: null, limit: 1_000 }));
  return due.map((row) => (row.kind === "parsed" ? row.row.eventId : row.eventId));
}

describe("the relay", () => {
  it("publishes an event owed while the publisher failed once it recovers, to one consumer run, with two loops waking together", async () => {
    const upstream = { down: true, sent: [] as DefinedEvent[] };
    const dispatching = createPublisher({ dispatcher: flow.dispatcher });
    const publisher: EventPublisher = {
      send: async (events) => {
        if (upstream.down) throw new Error("publisher unreachable (test fault)");
        upstream.sent.push(...(Array.isArray(events) ? events : [events]));
        await dispatching.send(events);
      },
    };
    const boundaryId = randomUUID();
    const event = resolved(boundaryId);
    await tx((trx) => store.record(trx, [event]));
    const [first, second] = [0, 1].map(() =>
      startOwedEventRelay({
        runInTx: tx,
        store,
        publisher,
        dispatcher: flow.dispatcher,
        bounds: { ...OWED_RELAY_BOUNDS, periodMs: 60 * 60_000 },
      }),
    );
    relays.push(expectDefined(first, "first loop"), expectDefined(second, "second loop"));

    await Promise.all(relays.map((relay) => relay.wake()));
    expect(await pendingIds()).toContain(event.id);

    upstream.down = false;
    await Promise.all(relays.map((relay) => relay.wake()));

    expect(await pendingIds()).not.toContain(event.id);
    const editId = `boundary-prompt-edit:${event.id}`;
    expect(await flow.temporal.client.workflow.getHandle(editId).result()).toMatchObject({
      outcome: "edited",
    });
    await until(() => edits.some((e) => e.boundaryId === boundaryId), 10_000);
    expect(edits.filter((e) => e.boundaryId === boundaryId)).toHaveLength(1);
    expect(upstream.sent.some((sent) => sent.id === event.id)).toBe(true);
  });
});

describe("DrizzleOwedEventStore on postgres-js", () => {
  it("keys the insert on the event id, and throws on another payload under it", async () => {
    const event = resolved(randomUUID());

    const first = expectDefined((await tx((trx) => store.record(trx, [event])))[0], "first");
    const again = expectDefined((await tx((trx) => store.record(trx, [event])))[0], "again");

    assertKind(first, "owed");
    assertKind(again, "owed");
    expect(again.row.id).toBe(first.row.id);
    await expect(
      tx((trx) =>
        store.record(trx, [{ ...event, data: { ...event.data, reason: "user_resume" } }]),
      ),
    ).rejects.toThrow(/another payload/);
  });

  it("fails the second of two concurrent settles with 40001, and a later settle deletes nothing", async () => {
    const outcome = expectDefined(
      (await tx((trx) => store.record(trx, [resolved(randomUUID())])))[0],
      "outcome",
    );
    assertKind(outcome, "owed");
    const id = outcome.row.id;

    const loser = await db
      .transaction(
        async (trx) => {
          // Takes the loser's snapshot before the winner commits.
          await store.backlog(trx);
          expect(await tx((winner) => store.settle(winner, [id]))).toBe(1);
          return store.settle(trx, [id]);
        },
        { isolationLevel: "repeatable read" },
      )
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(findPgErrorByCode(loser, ["40001"])).not.toBeNull();
    expect(await tx((trx) => store.settle(trx, [id]))).toBe(0);
  });
});
