/**
 * Routing over real stores (design/turn-workflow.md → Routing a wake, Tests):
 * each row of the table under each busy policy, the first match winning, and
 * a retry recording nothing twice.
 */

import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { inActivity } from "../../test/activity-context.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { openPipelineTurn } from "../../test/turn-preparation.js";
import { inboundMessages } from "../../transport/store/schema.js";
import type { RouteWakeArgs, TurnWakeOrigin } from "../handle-message/turn-activities.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turns } from "../store/schema.js";
import { DrizzleTurnStore } from "../store/turns.js";
import { admitWake } from "./admit-wake.js";
import { createRouteWakeActivities, type RouteWakeDeps, routeWake } from "./route-wake.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const turnStore = new DrizzleTurnStore();
const owedEventStore = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await close();
});

type Seeded = Awaited<ReturnType<typeof seedConversation>>;

function deps(
  runInTx: Transactor,
  busyPolicy: RouteWakeDeps["busyPolicy"],
): RouteWakeDeps & { relay: { wake: () => Promise<void> } } {
  const relay = mock<Pick<OwedEventRelay, "wake">>();
  relay.wake.mockResolvedValue(undefined);
  return { runInTx, turnStore, owedEvents: owedEventStore, relay, busyPolicy };
}

/** A pending scheduled inbound, which needs no session. */
async function inbound(conv: Seeded): Promise<string> {
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${crypto.randomUUID()}`,
      conversationId: conv.conversationId,
      content: "from scheduled",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  return expectDefined(row, "the inbound row").id;
}

const IdRowsSchema = z.object({ rows: z.array(z.object({ id: z.string() })) });

/** A pending `user` inbound, on a session of the conversation. */
async function userInbound(conv: Seeded): Promise<string> {
  const session = expectDefined(
    IdRowsSchema.parse(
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
    ).rows[0],
    "the session",
  ).id;
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "user",
      batchStatus: "pending",
      channelSessionId: session,
      conversationId: conv.conversationId,
      content: "from user",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  return expectDefined(row, "the inbound row").id;
}

/** Pause the held turn at `generation`, or resume it from that generation. */
async function transition(
  conv: Seeded,
  turnId: string,
  to: "paused" | "open",
  generation: number,
): Promise<void> {
  await tx(async (trx) => {
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conv.conversationId),
      "lock",
    );
    const moved =
      to === "paused"
        ? await turnStore.pauseTurn(trx, locked, turnId, { reason: "auth", generation })
        : await turnStore.resumeTurn(trx, locked, turnId, generation);
    expect(moved.kind).toBe(to === "paused" ? "paused" : "resumed");
  });
}

/** A turn held open on the conversation, admitting its pending rows. */
async function holdTurn(conv: Seeded): Promise<string> {
  const admitted = await admitWake(
    { runInTx: tx, turnStore, owedEvents: owedEventStore, relay: { wake: async () => undefined } },
    {
      conversationId: conv.conversationId,
      executionKey: `handle-message:${crypto.randomUUID()}`,
      wake: { origin: "window", triggerInboundId: null },
    },
  );
  const admission = admitted._unsafeUnwrap();
  assertKind(admission, "admitted");
  return admission.turn.id;
}

function args(conv: Seeded, wake: TurnWakeOrigin, wakeEventId: string): RouteWakeArgs {
  return { conversationId: conv.conversationId, wakeEventId, wake };
}

async function owedRows() {
  return db.select({ eventId: owedEvents.eventId, event: owedEvents.event }).from(owedEvents);
}

async function turnRow(turnId: string) {
  const [row] = await db.select().from(turns).where(eq(turns.id, turnId));
  return expectDefined(row, "the turn");
}

async function statusOf(id: string): Promise<string | undefined> {
  const [row] = await db
    .select({ status: inboundMessages.batchStatus })
    .from(inboundMessages)
    .where(eq(inboundMessages.id, id));
  return row?.status;
}

describe("routeWake", () => {
  it("is conversation_not_found for an unknown conversation, and records nothing", async () => {
    const d = deps(tx, "queue");

    const routed = await routeWake(d, {
      conversationId: crypto.randomUUID(),
      wakeEventId: "ready-1",
      wake: { origin: "settlement", turnId: crypto.randomUUID() },
    });

    expect(routed._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
    expect(await owedRows()).toEqual([]);
    expect(d.relay.wake).not.toHaveBeenCalled();
  });

  describe("a window wake", () => {
    it("is none with no pending row, before a held turn is read", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      const d = deps(tx, "queue");

      const routed = await routeWake(
        d,
        args(conv, { origin: "window", triggerInboundId: null }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "none" });
      expect((await turnRow(held)).deferredIds).toEqual([]);
      expect(await owedRows()).toEqual([]);
      expect(d.relay.wake).not.toHaveBeenCalled();
    });

    it("Defers its rows to a held open turn, off the lane", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const d = deps(tx, "queue");

      const routed = await routeWake(
        d,
        args(conv, { origin: "window", triggerInboundId: b }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
      expect((await turnRow(held)).deferredIds).toEqual([a, b]);
      expect(await statusOf(a)).toBe("pending");
      expect(await owedRows()).toEqual([]);
      expect(d.relay.wake).not.toHaveBeenCalled();
    });

    it("Defers a user-triggered wake to a paused turn and owes the pause notice at its generation", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      await transition(conv, held, "paused", 1);
      const a = await inbound(conv);
      const b = await userInbound(conv);
      const d = deps(tx, "queue");

      const routed = await routeWake(
        d,
        args(conv, { origin: "window", triggerInboundId: b }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({
        kind: "notify_paused",
        turnId: held,
        generation: 1,
      });
      expect(await turnRow(held)).toMatchObject({ status: "paused", deferredIds: [a, b] });
      expect(await statusOf(b)).toBe("pending");
      expect(await owedRows()).toEqual([]);
      expect(d.relay.wake).not.toHaveBeenCalled();
    });

    it("owes the pause notice at the generation of a later pause", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      await transition(conv, held, "paused", 1);
      await transition(conv, held, "open", 1);
      await transition(conv, held, "paused", 2);
      const row = await userInbound(conv);

      const routed = await routeWake(
        deps(tx, "queue"),
        args(conv, { origin: "window", triggerInboundId: row }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({
        kind: "notify_paused",
        turnId: held,
        generation: 2,
      });
    });

    it.each([
      ["a scheduled trigger", "scheduled"],
      ["no trigger", "none"],
    ] as const)("Defers a wake with %s to a paused turn with no notice", async (_, trigger) => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      await transition(conv, held, "paused", 1);
      const row = await inbound(conv);

      const routed = await routeWake(
        deps(tx, "queue"),
        args(
          conv,
          { origin: "window", triggerInboundId: trigger === "none" ? null : row },
          "ready-1",
        ),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
      expect((await turnRow(held)).deferredIds).toEqual([row]);
    });

    it("Defers a user-triggered wake to an open turn with no notice", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      const row = await userInbound(conv);

      const routed = await routeWake(
        deps(tx, "queue"),
        args(conv, { origin: "window", triggerInboundId: row }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
    });

    it("is none with no pending row, before a paused turn is read", async () => {
      const conv = await seedConversation(tx);
      const row = await userInbound(conv);
      const held = await holdTurn(conv);
      await transition(conv, held, "paused", 1);

      const routed = await routeWake(
        deps(tx, "queue"),
        args(conv, { origin: "window", triggerInboundId: row }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "none" });
    });

    it("forwards the owed turn/wake when no turn is held, claiming nothing", async () => {
      const conv = await seedConversation(tx);
      const row = await inbound(conv);
      const d = deps(tx, "queue");

      const routed = await routeWake(
        d,
        args(conv, { origin: "window", triggerInboundId: row }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "forwarded" });
      expect(await owedRows()).toEqual([
        {
          eventId: "turn-wake-ready-1",
          event: {
            name: "turn/wake",
            data: {
              conversationId: conv.conversationId,
              wakeEventId: "ready-1",
              origin: "window",
              triggerInboundId: row,
            },
          },
        },
      ]);
      expect(await statusOf(row)).toBe("pending");
      expect(d.relay.wake).toHaveBeenCalledTimes(1);
    });

    it("forwards a window wake with no trigger as one", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);

      await routeWake(
        deps(tx, "queue"),
        args(conv, { origin: "window", triggerInboundId: null }, "ready-1"),
      );

      const [owed] = await owedRows();
      expect(owed?.event).toMatchObject({ data: { origin: "window", triggerInboundId: null } });
    });
  });

  describe("a settlement or lapse wake", () => {
    it("forwards a settlement wake whatever the rows and the held turn, leaving Consume to admission", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      const d = deps(tx, "queue");

      const routed = await routeWake(
        d,
        args(conv, { origin: "settlement", turnId: held }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "forwarded" });
      expect(await owedRows()).toEqual([
        {
          eventId: "turn-wake-ready-1",
          event: {
            name: "turn/wake",
            data: {
              conversationId: conv.conversationId,
              wakeEventId: "ready-1",
              origin: "settlement",
              triggerInboundId: null,
              turnId: held,
            },
          },
        },
      ]);
      expect(await turnRow(held)).toMatchObject({ deferredIds: [], settlementWake: "none" });
      expect(d.relay.wake).toHaveBeenCalledTimes(1);
    });

    it.each(["settlement", "cooldown_lapse"] as const)(
      "forwards a %s wake beside a paused turn, deferring nothing",
      async (origin) => {
        const conv = await seedConversation(tx);
        await inbound(conv);
        const held = await holdTurn(conv);
        await transition(conv, held, "paused", 1);
        await userInbound(conv);
        const wake: TurnWakeOrigin =
          origin === "settlement" ? { origin, turnId: held } : { origin };

        const routed = await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1"));

        expect(routed._unsafeUnwrap()).toEqual({ kind: "forwarded" });
        expect((await turnRow(held)).deferredIds).toEqual([]);
        expect((await owedRows()).map((row) => row.eventId)).toEqual(["turn-wake-ready-1"]);
      },
    );

    it("forwards a lapse wake beside a held turn, deferring nothing", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      await inbound(conv);

      const routed = await routeWake(
        deps(tx, "queue"),
        args(conv, { origin: "cooldown_lapse" }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "forwarded" });
      expect((await turnRow(held)).deferredIds).toEqual([]);
      const [owed] = await owedRows();
      expect(owed?.event).toEqual({
        name: "turn/wake",
        data: {
          conversationId: conv.conversationId,
          wakeEventId: "ready-1",
          origin: "cooldown_lapse",
          triggerInboundId: null,
        },
      });
    });
  });

  describe("a retry", () => {
    it("appends the same ids again, and only a row arrived since", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      const a = await inbound(conv);
      const wake = { origin: "window", triggerInboundId: a } as const;

      await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1"));
      await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1"));
      expect((await turnRow(held)).deferredIds).toEqual([a]);

      const b = await inbound(conv);
      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual({
        kind: "deferred",
        turnId: held,
      });
      expect((await turnRow(held)).deferredIds).toEqual([a, b]);
    });

    it("returns notify_paused again while the turn stays paused, and deferred once it resumed", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const held = await holdTurn(conv);
      await transition(conv, held, "paused", 1);
      const a = await userInbound(conv);
      const wake = { origin: "window", triggerInboundId: a } as const;
      const notice = { kind: "notify_paused", turnId: held, generation: 1 };

      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual(notice);
      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual(notice);
      expect((await turnRow(held)).deferredIds).toEqual([a]);

      await transition(conv, held, "open", 1);
      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual({
        kind: "deferred",
        turnId: held,
      });
      expect((await turnRow(held)).deferredIds).toEqual([a]);
      expect(await owedRows()).toEqual([]);
    });

    it("records the turn/wake once across a transaction re-run and a retried attempt", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      // A transactor that runs the body twice, as a serialization retry does.
      const rerunning: Transactor = async (cb) => {
        await tx(cb);
        return tx(cb);
      };
      const wake = { origin: "window", triggerInboundId: null } as const;

      expect(
        (await routeWake(deps(rerunning, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual({
        kind: "forwarded",
      });
      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual({
        kind: "forwarded",
      });
      expect((await owedRows()).map((row) => row.eventId)).toEqual(["turn-wake-ready-1"]);
    });

    it("re-decides on the rows: a turn held since the forward takes the retry's rows", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const wake = { origin: "window", triggerInboundId: a } as const;
      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual({
        kind: "forwarded",
      });
      // Another wake's turn admits the row, and a row arrives behind it.
      const held = await holdTurn(conv);
      const b = await inbound(conv);

      expect(
        (await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1")))._unsafeUnwrap(),
      ).toEqual({
        kind: "deferred",
        turnId: held,
      });
      expect((await turnRow(held)).deferredIds).toEqual([b]);
    });

    it("logs a turn/wake recorded before and refused, and still forwards", async () => {
      const conv = await seedConversation(tx);
      await inbound(conv);
      const wake = { origin: "window", triggerInboundId: null } as const;
      await routeWake(deps(tx, "queue"), args(conv, wake, "ready-1"));
      const [owed] = await db.select({ id: owedEvents.id }).from(owedEvents);
      await tx((trx) =>
        owedEventStore.refuse(trx, expectDefined(owed, "the owed row").id, {
          reason: "invalid_event",
          issues: "refused by the test",
        }),
      );
      const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const d = deps(tx, "queue");

      expect((await routeWake(d, args(conv, wake, "ready-1")))._unsafeUnwrap()).toEqual({
        kind: "forwarded",
      });
      expect(error).toHaveBeenCalledWith(
        {
          conversationId: conv.conversationId,
          wakeEventId: "ready-1",
          refused: [{ eventId: "turn-wake-ready-1", reason: "invalid_event" }],
        },
        "route-wake: turn/wake recorded before and refused",
      );
    });
  });

  describe("under the interrupt policy", () => {
    /** A `user` turn held on the conversation, admitting one user row. */
    async function holdUserTurn(conv: Seeded): Promise<string> {
      await userInbound(conv);
      return holdTurn(conv);
    }

    function window(trigger: string | null): TurnWakeOrigin {
      return { origin: "window", triggerInboundId: trigger };
    }

    async function release(conv: Seeded, turnId: string): Promise<void> {
      await tx(async (trx) => {
        const locked = expectDefined(
          await turnStore.lockConversationForTurn(trx, conv.conversationId),
          "lock",
        );
        expect((await turnStore.releaseTurn(trx, locked, turnId)).kind).toBe("transitioned");
      });
    }

    it.each(["open", "paused"] as const)(
      "Defers a pending user trigger's rows to a held %s user turn and records the request",
      async (status) => {
        const conv = await seedConversation(tx);
        const held = await holdUserTurn(conv);
        if (status === "paused") await transition(conv, held, "paused", 1);
        const a = await inbound(conv);
        const b = await userInbound(conv);
        const d = deps(tx, "interrupt");

        const routed = await routeWake(d, args(conv, window(b), "ready-1"));

        const turn = await turnRow(held);
        expect(routed._unsafeUnwrap()).toEqual({
          kind: "interrupt",
          turnId: held,
          executionKey: turn.executionKey,
        });
        expect(turn).toMatchObject({ status, deferredIds: [a, b], interruptWakeId: "ready-1" });
        expect(await statusOf(b)).toBe("pending");
        expect(await owedRows()).toEqual([]);
        expect(d.relay.wake).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["open", { kind: "deferred" }],
      ["paused", { kind: "notify_paused", generation: 1 }],
    ] as const)(
      "records no request under queue, on a held %s user turn",
      async (status, verdict) => {
        const conv = await seedConversation(tx);
        const held = await holdUserTurn(conv);
        if (status === "paused") await transition(conv, held, "paused", 1);
        const b = await userInbound(conv);

        const routed = await routeWake(deps(tx, "queue"), args(conv, window(b), "ready-1"));

        expect(routed._unsafeUnwrap()).toEqual({ ...verdict, turnId: held });
        expect(await turnRow(held)).toMatchObject({ deferredIds: [b], interruptWakeId: null });
      },
    );

    it("records no request for a scheduled trigger, Deferring as under queue", async () => {
      const conv = await seedConversation(tx);
      const held = await holdUserTurn(conv);
      const a = await userInbound(conv);
      const b = await inbound(conv);

      const routed = await routeWake(deps(tx, "interrupt"), args(conv, window(b), "ready-1"));

      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
      expect(await turnRow(held)).toMatchObject({ deferredIds: [a, b], interruptWakeId: null });
    });

    it("records no request on a held pipeline turn, Deferring the user's rows to it", async () => {
      const conv = await seedConversation(tx);
      const { id: held } = await openPipelineTurn(db, tx, conv.conversationId);
      const row = await userInbound(conv);

      const routed = await routeWake(
        deps(tx, "interrupt"),
        args(conv, { origin: "window", triggerInboundId: row }, "ready-1"),
      );

      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
      expect(await turnRow(held)).toMatchObject({ deferredIds: [row], interruptWakeId: null });
    });

    it("records no request for a user trigger no longer pending", async () => {
      const conv = await seedConversation(tx);
      // The trigger is the row the held turn admitted; another row is pending.
      const trigger = await userInbound(conv);
      const held = await holdTurn(conv);
      const b = await userInbound(conv);

      const routed = await routeWake(deps(tx, "interrupt"), args(conv, window(trigger), "ready-1"));

      expect(await statusOf(trigger)).toBe("claimed");
      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
      expect(await turnRow(held)).toMatchObject({ deferredIds: [b], interruptWakeId: null });
    });

    it.each(["open", "paused"] as const)(
      "records no request on a held %s scheduled turn",
      async (status) => {
        const conv = await seedConversation(tx);
        await inbound(conv);
        const held = await holdTurn(conv);
        if (status === "paused") await transition(conv, held, "paused", 1);
        const b = await userInbound(conv);

        const routed = await routeWake(deps(tx, "interrupt"), args(conv, window(b), "ready-1"));

        expect(routed._unsafeUnwrap()).toEqual(
          status === "paused"
            ? { kind: "notify_paused", turnId: held, generation: 1 }
            : { kind: "deferred", turnId: held },
        );
        expect(await turnRow(held)).toMatchObject({
          batchSource: "scheduled",
          deferredIds: [b],
          interruptWakeId: null,
        });
      },
    );

    it("records no request for an operator's wake, which names no trigger", async () => {
      const conv = await seedConversation(tx);
      const held = await holdUserTurn(conv);
      const b = await userInbound(conv);

      const routed = await routeWake(deps(tx, "interrupt"), args(conv, window(null), "ready-1"));

      expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
      expect(await turnRow(held)).toMatchObject({ deferredIds: [b], interruptWakeId: null });
    });

    it.each(["open", "paused"] as const)(
      "Defers a second user wake to a held %s turn that carries a request, with no notice",
      async (status) => {
        const conv = await seedConversation(tx);
        const held = await holdUserTurn(conv);
        if (status === "paused") await transition(conv, held, "paused", 1);
        const b = await userInbound(conv);
        await routeWake(deps(tx, "interrupt"), args(conv, window(b), "ready-1"));
        const c = await userInbound(conv);

        const routed = await routeWake(deps(tx, "interrupt"), args(conv, window(c), "ready-2"));

        expect(routed._unsafeUnwrap()).toEqual({ kind: "deferred", turnId: held });
        expect(await turnRow(held)).toMatchObject({
          status,
          deferredIds: [b, c],
          interruptWakeId: "ready-1",
        });
      },
    );

    it("answers a retry with the recorded request, writing nothing, across a transaction re-run", async () => {
      const conv = await seedConversation(tx);
      const held = await holdUserTurn(conv);
      const b = await userInbound(conv);
      const rerunning: Transactor = async (cb) => {
        await tx(cb);
        return tx(cb);
      };
      const wake = window(b);

      const first = await routeWake(deps(rerunning, "interrupt"), args(conv, wake, "ready-1"));
      const c = await userInbound(conv);
      const retried = await routeWake(deps(tx, "interrupt"), args(conv, wake, "ready-1"));

      const { executionKey } = await turnRow(held);
      const answer = { kind: "interrupt", turnId: held, executionKey };
      expect(first._unsafeUnwrap()).toEqual(answer);
      expect(retried._unsafeUnwrap()).toEqual(answer);
      // The retry is answered before any Defer: the row arrived since stays undeferred.
      expect(await turnRow(held)).toMatchObject({ deferredIds: [b], interruptWakeId: "ready-1" });
      expect(await statusOf(c)).toBe("pending");
    });

    it("answers a retry after the turn exited with its old execution key, requesting nothing on a newer turn", async () => {
      const conv = await seedConversation(tx);
      const stopped = await holdUserTurn(conv);
      const b = await userInbound(conv);
      const wake = window(b);
      await routeWake(deps(tx, "interrupt"), args(conv, wake, "ready-1"));
      await release(conv, stopped);
      const { executionKey } = await turnRow(stopped);
      const answer = { kind: "interrupt", turnId: stopped, executionKey };
      // The settlement's turn admits every row; no pending row is left.
      const newer = await holdTurn(conv);
      const d = deps(tx, "interrupt");

      expect((await routeWake(d, args(conv, wake, "ready-1")))._unsafeUnwrap()).toEqual(answer);

      await userInbound(conv);
      expect((await routeWake(d, args(conv, wake, "ready-1")))._unsafeUnwrap()).toEqual(answer);
      expect(await turnRow(newer)).toMatchObject({ deferredIds: [], interruptWakeId: null });
      expect(await turnRow(stopped)).toMatchObject({ status: "failed", failureKind: "released" });
      expect(await owedRows()).toEqual([]);
      expect(d.relay.wake).not.toHaveBeenCalled();
    });
  });
});

describe("createRouteWakeActivities", () => {
  function activityDeps(deliveryRouter: ReturnType<typeof mockDeliveryRouter>) {
    return { ...deps(tx, "queue"), agentStore: new DrizzleAgentStore(), deliveryRouter };
  }

  it("returns the verdict, and a deleted conversation as an outcome", async () => {
    const conv = await seedConversation(tx);
    await inbound(conv);
    const { routeWake: activity } = createRouteWakeActivities(activityDeps(mockDeliveryRouter()));

    expect(
      await activity(args(conv, { origin: "window", triggerInboundId: null }, "ready-1")),
    ).toEqual({
      ok: true,
      value: { kind: "forwarded" },
    });
    expect(
      await activity({
        conversationId: crypto.randomUUID(),
        wakeEventId: "ready-2",
        wake: { origin: "cooldown_lapse" },
      }),
    ).toEqual({ ok: false, error: { kind: "conversation_not_found" } });
  });

  it("binds notifyPaused: the notice for a turn paused at the generation", async () => {
    const conv = await seedConversation(tx);
    await inbound(conv);
    const turnId = await holdTurn(conv);
    await tx(async (trx) => {
      const locked = expectDefined(
        await turnStore.lockConversationForTurn(trx, conv.conversationId),
        "lock",
      );
      await turnStore.pauseTurn(trx, locked, turnId, { reason: "auth", generation: 1 });
    });
    const deliveryRouter = mockDeliveryRouter();
    const { notifyPaused } = createRouteWakeActivities(activityDeps(deliveryRouter));

    await inActivity("1", () =>
      notifyPaused({ conversationId: conv.conversationId, turnId, generation: 2 }),
    );
    expect(deliveryRouter.notifyTurn).not.toHaveBeenCalled();
    await inActivity("1", () =>
      notifyPaused({ conversationId: conv.conversationId, turnId, generation: 1 }),
    );
    expect(deliveryRouter.notifyTurn).toHaveBeenCalledOnce();
  });
});
