/**
 * `applyCorrections` over the real store: one rule's statements,
 * contradictions and withdrawals, read in every order that can happen.
 *
 * A timeline spells what the user said, a day apart: `S` states the rule, `C`
 * contradicts it, `W` withdraws it in the turn (`rule_remove`), at once and so
 * never late. A turn is read at any time after it took place.
 *
 * What a rule comes to is its evidence: live, or how many statements count
 * toward it while it is learning. A live rule's count isn't compared: it only
 * weighs a merge, and a statement from before a contradiction that was read
 * late still adds to it, since going live drops the contradiction. A rule reset to 0 and a retired one are the same here, since each
 * needs two new statements and takes none from before.
 *
 * Every order comes to what reading in order does, with one exception: a
 * contradiction only acts on a rule still learning when it is read. So one
 * that meets no rule yet, or a live one, leaves no trace, and one read before
 * the statement that would have taken the rule live first does count. The rule
 * then comes to the statements since the last contradiction that found it
 * learning.
 */

import { randomUUID } from "node:crypto";
import { ne, sql } from "drizzle-orm";
import * as R from "remeda";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import {
  conversations,
  messages,
  profiles,
  steeringRules,
  turnObservations,
  users,
} from "../store/schema.js";
import { applyCorrections } from "./extract-corrections.js";

const RULE = "Use bullet points";
const DAY_MS = 86_400_000;

const TIMELINES = [
  ...["SS", "SC", "SSC", "SCS", "SCC", "CSS", "CSC"],
  ...["SSSC", "SSCS", "SCSS", "SCSC", "SCCS", "CSCS", "CCSS"],
  ...["SCSCS", "SCCSS", "SSCSS"],
  ...["SSW", "SSWS", "SSWC", "SSSWS", "SSCWS", "SSWSS", "SSWSC", "SSWCS", "SSCWSC", "SSCWSS"],
];

type Event = { kind: string; at: Date; turnId: string };
/** `live`, or the statements that count toward the rule. */
type Evidence = "live" | number;

const store = new DrizzleAgentStore();
let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
}, 60_000);
beforeEach(() => truncateAll(db));
afterAll(() => close());

/** The timeline's turns, dated so that its withdrawal, which the store dates itself, is now. */
async function seed(timeline: string) {
  const [user] = await db.insert(users).values({}).returning({ id: users.id });
  const [profile] = await db
    .insert(profiles)
    .values({ name: "main", basePrompt: "", model: "m", toolSet: [] })
    .returning({ id: profiles.id });
  const userId = expectDefined(user, "user").id;
  const profileId = expectDefined(profile, "profile").id;
  const now = Date.now();
  const withdrawnOn = timeline.includes("W") ? timeline.indexOf("W") : timeline.length;
  const events: Event[] = [];
  for (const [day, kind] of [...timeline].entries()) {
    const at = new Date(now + (day - withdrawnOn) * DAY_MS);
    // Orders differ across conversations only: one conversation's turns are read oldest first.
    const [conversation] = await db
      .insert(conversations)
      .values({ userId, profileId, isPrivate: true })
      .returning({ id: conversations.id });
    const conversationId = expectDefined(conversation, "conversation").id;
    const turnCursor = randomUUID();
    await db.insert(messages).values({
      conversationId,
      role: "user",
      content: kind,
      profileId,
      model: "m",
      lastInboundMessageId: turnCursor,
      firstInboundMessageId: null,
      outputTokens: -1,
      createdAt: at,
    });
    const [observation] = await db
      .insert(turnObservations)
      .values({
        conversationId,
        turnCursor,
        turnKind: "chat",
        phase: "corrections",
        status: "applied",
        attempts: 0,
        updatedAt: sql`now()`,
      })
      .returning({ id: turnObservations.id });
    events.push({ kind, at, turnId: expectDefined(observation, "observation").id });
  }
  return { events, scope: { userId, profileId, seesUserRules: true } };
}

/** Every order of `events` in which nothing is read before it was said. */
function readingOrders(events: ReadonlyArray<Event>): Event[][] {
  if (events.length === 0) return [[]];
  const withdrawal = events.find((e) => e.kind === "W");
  return events.flatMap((next) => {
    const early = withdrawal !== undefined && next.at > withdrawal.at;
    return early
      ? []
      : readingOrders(events.filter((e) => e !== next)).map((rest) => [next, ...rest]);
  });
}

/**
 * Read the events in `order`, as the model would call them: a rule that is
 * listed is reinforced or contradicted, one that isn't is new. Null for an
 * order whose withdrawal finds no live rule: the user can't withdraw a rule
 * `# Rules` doesn't show.
 */
async function read(
  order: ReadonlyArray<Event>,
  scope: { userId: string; profileId: string; seesUserRules: boolean },
): Promise<{ evidence: Evidence; acting: ReadonlyArray<Event> } | null> {
  await db.delete(steeringRules);
  const acting: Event[] = [];
  for (const event of order) {
    const done = await tx(async (trx) => {
      if (event.kind === "W") {
        const { retired } = await store.retireRulesByText(trx, {
          text: RULE,
          ...R.pick(scope, ["userId", "profileId"]),
          restricted: false,
        });
        return retired.length > 0;
      }
      const [listed] = await store.getCorrections(trx, scope.profileId);
      if (event.kind === "C" && listed === undefined) return true;
      if (event.kind === "C" && listed?.status === "learning") acting.push(event);
      const base = { rule: RULE, category: "style" as const, reasoning: "r", evidence: "e" };
      const item =
        listed === undefined
          ? { ...base, action: "new" as const, matchedExistingRuleId: null, channelType: null }
          : {
              ...base,
              action: event.kind === "S" ? ("reinforce" as const) : ("contradiction" as const),
              matchedExistingRuleId: "R1",
            };
      await applyCorrections(
        trx,
        {
          items: [item],
          rulesByLabel: new Map(listed ? [["R1", { ...listed, setByUser: false }]] : []),
        },
        {
          turnObservationId: event.turnId,
          saidAt: event.at,
          scope,
          activeChannelTypes: [],
          store,
        },
      );
      return true;
    });
    if (!done) return null;
  }
  const rows = await db.select().from(steeringRules).where(ne(steeringRules.status, "retired"));
  expect(rows.length).toBeLessThanOrEqual(1);
  const [rule] = rows;
  // A withdrawal closes what was said before it, so no contradiction from then marks a new rule.
  const marker = order.find((e) => e.turnId === rule?.contradictedInTurnId);
  const withdrawal = order.find((e) => e.kind === "W");
  if (marker !== undefined && withdrawal !== undefined) {
    expect(marker.at.getTime()).toBeGreaterThan(withdrawal.at.getTime());
  }
  return { evidence: rule?.status === "live" ? "live" : (rule?.observationCount ?? 0), acting };
}

/** The statements since the last withdrawal or contradiction in `acting`. */
function evidenceSince(events: ReadonlyArray<Event>, acting: ReadonlyArray<Event>): Evidence {
  const cut = events.findLastIndex((e) => e.kind === "W" || acting.includes(e));
  const count = events.slice(cut + 1).filter((e) => e.kind === "S").length;
  return count >= 2 ? "live" : count;
}

describe("applyCorrections in every reading order", { timeout: 60_000 }, () => {
  it.each(TIMELINES)("%s", async (timeline) => {
    const { events, scope } = await seed(timeline);
    const inOrder = expectDefined(await read(events, scope), "reading in order");
    expect(inOrder.evidence).toBe(evidenceSince(events, inOrder.acting));
    const wrong: string[] = [];
    for (const order of readingOrders(events)) {
      const result = await read(order, scope);
      if (result === null) continue;
      const sameActing =
        R.difference(result.acting, inOrder.acting).length === 0 &&
        R.difference(inOrder.acting, result.acting).length === 0;
      const expected = sameActing ? inOrder.evidence : evidenceSince(events, result.acting);
      if (result.evidence !== expected) {
        const days = order.map((e) => `${e.kind}${events.indexOf(e) + 1}`).join(" ");
        wrong.push(`${days}: ${result.evidence}, expected ${expected}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
