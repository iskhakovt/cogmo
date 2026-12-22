import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { buildBoundaryResolvedEvent, buildInboundArrivedEvent } from "../../inngest/events.js";
import { assertKind, expectDefined, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { OwedEvent } from "../owed/events.js";
import { DrizzleOwedEventStore } from "./index.js";
import { owedEvents } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

function arrival(inboundMessageId: string): OwedEvent {
  return buildInboundArrivedEvent({ conversationId: "conv-1", inboundMessageId });
}

/** `in-1`'s id, with data another conversation's. */
const OTHER_IN_1: OwedEvent = buildInboundArrivedEvent({
  conversationId: "conv-2",
  inboundMessageId: "in-1",
});

function record(events: ReadonlyArray<OwedEvent>) {
  return tx((trx) => store.record(trx, events));
}

async function ids(): Promise<string[]> {
  const due = await tx((trx) => store.listDue(trx, { afterId: null, limit: 100 }));
  return due.map((row) => (row.kind === "parsed" ? row.row.eventId : row.eventId));
}

async function refuseByEventId(eventId: string): Promise<void> {
  const due = await tx((trx) => store.listDue(trx, { afterId: null, limit: 100 }));
  const row = expectDefined(
    due.find((d) => d.kind === "parsed" && d.row.eventId === eventId),
    eventId,
  );
  assertKind(row, "parsed");
  await tx((trx) =>
    store.refuse(trx, row.row.id, { reason: "invalid_event", issues: "dispatch refused" }),
  );
}

describe("record", () => {
  it("inserts each event pending, keyed on its id, in input order", async () => {
    const outcomes = await record([arrival("in-1"), arrival("in-2")]);

    expect(outcomes.map((o) => o.kind)).toEqual(["owed", "owed"]);
    const first = expectDefined(outcomes[0], "first");
    assertKind(first, "owed");
    expect(first).toMatchObject({
      row: {
        eventId: "inbound-arrived-in-1",
        event: {
          name: "inbound/arrived",
          data: { conversationId: "conv-1", inboundMessageId: "in-1" },
        },
      },
    });
    expect(await ids()).toEqual(["inbound-arrived-in-1", "inbound-arrived-in-2"]);
  });

  it("leaves one row when an id is recorded twice, returning it owed both times", async () => {
    const first = expectDefined((await record([arrival("in-1")]))[0], "first");
    const second = expectDefined((await record([arrival("in-1")]))[0], "second");

    assertKind(first, "owed");
    assertKind(second, "owed");
    expect(second.row.id).toBe(first.row.id);
    expect(await ids()).toEqual(["inbound-arrived-in-1"]);
  });

  it("collapses one event repeated in a batch", async () => {
    expect(await record([arrival("in-1"), arrival("in-1")])).toHaveLength(1);
  });

  it("returns refused for an id recorded before and refused, leaving it refused", async () => {
    await record([arrival("in-1")]);
    await refuseByEventId("inbound-arrived-in-1");

    const outcome = expectDefined((await record([arrival("in-1")]))[0], "outcome");

    expect(outcome).toEqual({
      kind: "refused",
      eventId: "inbound-arrived-in-1",
      reason: "invalid_event",
    });
    expect(await tx((trx) => store.backlog(trx))).toMatchObject({ refused: 1 });
  });

  it("throws on an id already recorded with another payload, rolling the owing transaction back", async () => {
    await record([arrival("in-1")]);

    await expect(record([arrival("in-9"), OTHER_IN_1])).rejects.toThrow(/another payload/);
    expect(await ids()).toEqual(["inbound-arrived-in-1"]);
  });

  it("throws on one id with two payloads in one batch", async () => {
    await expect(record([arrival("in-1"), OTHER_IN_1])).rejects.toThrow(/two payloads/);
  });

  it("throws on a payload its schema rejects", async () => {
    const bad = { ...arrival("in-1"), data: { conversationId: 7 } } as unknown as OwedEvent;

    await expect(record([bad])).rejects.toThrow();
    expect(await ids()).toEqual([]);
  });

  it("rolls back with the transaction that recorded it", async () => {
    await expect(
      tx(async (trx) => {
        await store.record(trx, [arrival("in-1")]);
        throw new Error("the owing transaction failed");
      }),
    ).rejects.toThrow("the owing transaction failed");

    expect(await ids()).toEqual([]);
  });
});

describe("findRecorded", () => {
  it("reads an id as owed, refused with its reason, or not recorded", async () => {
    await record([arrival("in-1"), arrival("in-2")]);
    await refuseByEventId("inbound-arrived-in-2");
    const ids = ["in-1", "in-2", "in-3"].map((id) => `inbound-arrived-${id}`);

    expect(await tx((trx) => store.findRecorded(trx, ids))).toEqual(
      new Map([
        ["inbound-arrived-in-1", { kind: "owed" }],
        [
          "inbound-arrived-in-2",
          { kind: "refused", eventId: "inbound-arrived-in-2", reason: "invalid_event" },
        ],
      ]),
    );
    expect(await tx((trx) => store.findRecorded(trx, []))).toEqual(new Map());
  });
});

describe("listDue", () => {
  it("returns pending rows oldest id first, past the cursor, up to the limit", async () => {
    await record([arrival("in-1"), arrival("in-2"), arrival("in-3")]);

    const firstPage = await tx((trx) => store.listDue(trx, { afterId: null, limit: 2 }));
    expect(firstPage).toHaveLength(2);
    const last = expectDefined(firstPage[1], "second row");
    assertKind(last, "parsed");
    const secondPage = await tx((trx) => store.listDue(trx, { afterId: last.row.id, limit: 2 }));

    expect(
      [...firstPage, ...secondPage].map((d) => (d.kind === "parsed" ? d.row.eventId : d.eventId)),
    ).toEqual(["inbound-arrived-in-1", "inbound-arrived-in-2", "inbound-arrived-in-3"]);
  });

  it("skips refused rows", async () => {
    await record([arrival("in-1"), arrival("in-2")]);
    await refuseByEventId("inbound-arrived-in-1");

    expect(await ids()).toEqual(["inbound-arrived-in-2"]);
  });

  it("returns a row the schema rejects as unparseable beside parsed ones", async () => {
    await record([arrival("in-1")]);
    await db.execute(
      sql`INSERT INTO owed_events (event_id, event, status) VALUES ('bad-1', '{"name":"inbound/arrived","data":{}}', 'pending')`,
    );
    await record([
      buildBoundaryResolvedEvent({
        boundaryId: "b1",
        channelId: "ch-1",
        channelSessionId: "session-1",
        promptMessageId: "m-1",
        resolvedConversationId: "conv-1",
        reason: "user_fresh",
        drainedInboundCount: 0,
      }),
    ]);

    const due = await tx((trx) => store.listDue(trx, { afterId: null, limit: 10 }));

    expect(due.map((d) => d.kind)).toEqual(["parsed", "unparseable", "parsed"]);
    const bad = expectDefined(due[1], "bad row");
    assertKind(bad, "unparseable");
    expect(bad.eventId).toBe("bad-1");
    expect(bad.issues).toMatch(/data\.conversationId/);
  });
});

describe("settle", () => {
  it("deletes pending rows and reports zero for a row in another state", async () => {
    await record([arrival("in-1"), arrival("in-2")]);
    const due = await tx((trx) => store.listDue(trx, { afterId: null, limit: 10 }));
    const rowIds = due.flatMap((d) => (d.kind === "parsed" ? [d.row.id] : []));
    await refuseByEventId("inbound-arrived-in-2");

    expect(await tx((trx) => store.settle(trx, rowIds))).toBe(1);
    expect(await tx((trx) => store.settle(trx, rowIds))).toBe(0);
    expect(await tx((trx) => store.backlog(trx))).toEqual({ oldestPendingAt: null, refused: 1 });
  });
});

describe("refuse", () => {
  it("refuses a pending row once and reports stale after", async () => {
    const outcome = expectDefined((await record([arrival("in-1")]))[0], "outcome");
    assertKind(outcome, "owed");
    const refusal = { reason: "unparseable" as const, issues: "unknown name" };

    expect(await tx((trx) => store.refuse(trx, outcome.row.id, refusal))).toEqual({
      kind: "refused",
    });
    expect(await tx((trx) => store.refuse(trx, outcome.row.id, refusal))).toEqual({
      kind: "stale",
    });
  });
});

describe("backlog", () => {
  it("reports the oldest pending row's creation and the refused count", async () => {
    expect(await tx((trx) => store.backlog(trx))).toEqual({ oldestPendingAt: null, refused: 0 });
    const outcome = expectDefined((await record([arrival("in-1"), arrival("in-2")]))[0], "outcome");
    assertKind(outcome, "owed");
    const [first] = await db
      .select({ createdAt: owedEvents.createdAt })
      .from(owedEvents)
      .where(eq(owedEvents.id, outcome.row.id));

    expect(await tx((trx) => store.backlog(trx))).toEqual({
      oldestPendingAt: expectDefined(first, "first row").createdAt,
      refused: 0,
    });
  });
});

describe("inspect", () => {
  it("lists refused rows with the event's name and the pending count and oldest creation", async () => {
    await record([arrival("in-1"), arrival("in-2"), arrival("in-3")]);
    await refuseByEventId("inbound-arrived-in-2");
    await db.execute(
      sql`INSERT INTO owed_events (event_id, event, status, refusal_reason, refusal_issues)
          VALUES ('bad-1', '["not an object"]', 'refused', 'unparseable', 'expected an object')`,
    );
    const [oldest] = await db
      .select({ createdAt: owedEvents.createdAt })
      .from(owedEvents)
      .where(eq(owedEvents.eventId, "inbound-arrived-in-1"));

    const view = await tx((trx) => store.inspect(trx));

    expect(view.pending).toEqual({
      count: 2,
      oldestAt: expectDefined(oldest, "oldest").createdAt,
    });
    expect(view.refused).toEqual([
      {
        id: expect.any(String),
        eventId: "inbound-arrived-in-2",
        name: "inbound/arrived",
        reason: "invalid_event",
        issues: "dispatch refused",
        createdAt: expect.any(Date),
      },
      {
        id: expect.any(String),
        eventId: "bad-1",
        name: null,
        reason: "unparseable",
        issues: "expected an object",
        createdAt: expect.any(Date),
      },
    ]);
  });

  it.each([
    ["a number", "7"],
    ["an object", '{"message":"private"}'],
  ])("returns a null name for a refused row whose name is %s", async (_, name) => {
    await db.execute(
      sql`INSERT INTO owed_events (event_id, event, status, refusal_reason, refusal_issues)
          VALUES ('bad-1', ${`{"name":${name},"data":{}}`}::jsonb, 'refused', 'unparseable', 'bad name')`,
    );

    const view = await tx((trx) => store.inspect(trx));

    expect(view.refused.map((row) => row.name)).toEqual([null]);
  });

  it("reports an empty table as nothing refused and nothing pending", async () => {
    expect(await tx((trx) => store.inspect(trx))).toEqual({
      refused: [],
      pending: { count: 0, oldestAt: null },
    });
  });
});

describe("retry", () => {
  it("returns the named refused row to pending with its refusal cleared, once, leaving another refused", async () => {
    await record([arrival("in-1"), arrival("in-2")]);
    await refuseByEventId("inbound-arrived-in-1");
    await refuseByEventId("inbound-arrived-in-2");

    expect(await tx((trx) => store.retry(trx, "inbound-arrived-in-1"))).toEqual({
      kind: "transitioned",
    });
    expect(await ids()).toEqual(["inbound-arrived-in-1"]);
    const [row] = await db
      .select({ reason: owedEvents.refusalReason, issues: owedEvents.refusalIssues })
      .from(owedEvents)
      .where(eq(owedEvents.eventId, "inbound-arrived-in-1"));
    expect(row).toEqual({ reason: null, issues: null });
    const view = await tx((trx) => store.inspect(trx));
    expect(view.refused.map((r) => [r.eventId, r.reason])).toEqual([
      ["inbound-arrived-in-2", "invalid_event"],
    ]);
    expect(await tx((trx) => store.retry(trx, "inbound-arrived-in-1"))).toEqual({
      kind: "stale",
    });
  });

  it("reports stale for a pending row, leaving it pending", async () => {
    await record([arrival("in-1")]);

    expect(await tx((trx) => store.retry(trx, "inbound-arrived-in-1"))).toEqual({
      kind: "stale",
    });
    expect(await ids()).toEqual(["inbound-arrived-in-1"]);
  });

  it("reports not_found for an id no row holds", async () => {
    expect(await tx((trx) => store.retry(trx, "inbound-arrived-in-9"))).toEqual({
      kind: "not_found",
    });
  });
});

describe("discard", () => {
  it("deletes the named refused row, once, leaving another refused", async () => {
    await record([arrival("in-1"), arrival("in-2"), arrival("in-3")]);
    await refuseByEventId("inbound-arrived-in-1");
    await refuseByEventId("inbound-arrived-in-3");

    expect(await tx((trx) => store.discard(trx, "inbound-arrived-in-1"))).toEqual({
      kind: "transitioned",
    });
    expect(await tx((trx) => store.discard(trx, "inbound-arrived-in-1"))).toEqual({
      kind: "not_found",
    });
    expect(await ids()).toEqual(["inbound-arrived-in-2"]);
    const view = await tx((trx) => store.inspect(trx));
    expect(view.refused.map((r) => r.eventId)).toEqual(["inbound-arrived-in-3"]);
  });

  it("reports stale for a pending row, leaving it pending", async () => {
    await record([arrival("in-1")]);

    expect(await tx((trx) => store.discard(trx, "inbound-arrived-in-1"))).toEqual({
      kind: "stale",
    });
    expect(await ids()).toEqual(["inbound-arrived-in-1"]);
  });

  it("reports not_found for an id no row holds", async () => {
    expect(await tx((trx) => store.discard(trx, "inbound-arrived-in-9"))).toEqual({
      kind: "not_found",
    });
  });
});

describe("chk_owed_events_refusal", () => {
  const insert = (status: string, reason: string | null, issues: string | null) =>
    db.execute(
      sql`INSERT INTO owed_events (event_id, event, status, refusal_reason, refusal_issues)
          VALUES (${`e-${status}-${reason}-${issues}`}, '{}', ${status}::owed_event_status, ${reason}::owed_event_refusal, ${issues})`,
    );

  const rejected = (statement: Promise<unknown>) =>
    statement.then(
      () => null,
      (error: unknown) => error,
    );

  it.each([
    ["refused", null, null],
    ["refused", "invalid_event", null],
    ["refused", null, "issues"],
    ["pending", "invalid_event", null],
    ["pending", null, "issues"],
    ["pending", "invalid_event", "issues"],
  ])("rejects status %s with reason %s and issues %s", async (status, reason, issues) => {
    expectPgError(
      await rejected(insert(status, reason, issues)),
      "23514",
      "chk_owed_events_refusal",
    );
  });

  it("accepts a whole refusal and a bare pending row", async () => {
    await insert("refused", "unparseable", "issues");
    await insert("pending", null, null);
  });

  it("rejects an empty event id", async () => {
    expectPgError(
      await rejected(
        db.execute(
          sql`INSERT INTO owed_events (event_id, event, status) VALUES ('', '{}', 'pending')`,
        ),
      ),
      "23514",
      "chk_owed_events_event_id",
    );
  });
});
