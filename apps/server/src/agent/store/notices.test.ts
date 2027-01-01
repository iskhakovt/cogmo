import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedSkillResult } from "../../test/skill-run-fixtures.js";
import { DrizzleAgentStore, type NoticeIdentity, type SendingNotice } from "./index.js";
import { notices } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

const RESULT: NoticeIdentity = { kind: "skill_result", key: "skill-result:run-1" };

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function sendingNotice(): Promise<SendingNotice> {
  const { profileId, conversationId } = await seedConversation(tx);
  return {
    status: "sending",
    conversationId,
    text: "EUR 1.09",
    about: { subject: "rates", profileId },
  };
}

describe("DrizzleNoticeStore", () => {
  it("keeps the first notice under a key whatever is inserted after it", async () => {
    const sending = await sendingNotice();

    const first = await tx((trx) => store.insertNotice(trx, RESULT, sending));
    const again = await tx((trx) =>
      store.insertNotice(trx, RESULT, { status: "skipped", reason: "not_placed" }),
    );

    expect(again).toEqual(first);
    expect(await db.select().from(notices)).toHaveLength(1);
  });

  it("settles a notice being sent once", async () => {
    const sending = await sendingNotice();
    const { id } = await tx((trx) => store.insertNotice(trx, RESULT, sending));

    expect(
      await tx((trx) => store.settleNotice(trx, id, { status: "failed", reason: "post_failed" })),
    ).toMatchObject({ id, status: "failed" });
    expect(await tx((trx) => store.settleNotice(trx, id, { status: "sent" }))).toMatchObject({
      status: "failed",
      reason: "post_failed",
    });
    expect(await tx((trx) => store.findNotice(trx, RESULT.key))).toMatchObject({
      status: "failed",
      reason: "post_failed",
    });
  });

  it("settles every notice still being sent as lost, and no other", async () => {
    const sending = await sendingNotice();
    const insert = (key: string) =>
      tx((trx) => store.insertNotice(trx, { kind: "turn", key }, { ...sending, about: null }));
    const [sent] = [await insert("sent"), await insert("left")];
    await tx((trx) => store.settleNotice(trx, sent.id, { status: "sent" }));

    expect(await tx((trx) => store.settleLostNotices(trx))).toBe(1);

    expect(await tx((trx) => store.findNotice(trx, "left"))).toMatchObject({
      status: "failed",
      reason: "outcome_lost",
    });
    expect(await tx((trx) => store.findNotice(trx, "sent"))).toMatchObject({ status: "sent" });
  });

  it("refuses a row whose data doesn't fit its status", async () => {
    const { conversationId, text, about: made } = await sendingNotice();
    const { subject, profileId } = expectDefined(made, "about");
    const about = { subject, profileId };
    const placed = { conversationId, text, ...about };

    for (const [row, constraint] of [
      [{ ...about, status: "sent" }, "chk_notices_placed"],
      [{ conversationId, text, status: "skipped", reason: "not_placed" }, "chk_notices_placed"],
      [{ conversationId, text, status: "sent" }, "chk_notices_about"],
      [{ ...placed, subject: null, status: "sent" }, "chk_notices_about"],
      [{ ...about, status: "skipped", reason: "not_placed" }, "chk_notices_about"],
      [{ ...placed, status: "failed" }, "chk_notices_reason"],
    ] as const) {
      const refused = await db
        .insert(notices)
        .values({ ...RESULT, ...row })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expectPgError(refused, "23514", constraint);
    }
  });
});

describe("scheduled skills' results", () => {
  const SENT = { status: "sent" } as const;

  async function setup() {
    const seeded = await seedConversation(tx);
    const { profileId, conversationId, stamp } = seeded;
    const say = async () =>
      (
        await tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role: "user",
            content: "hello",
            lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
            firstInboundMessageId: null,
            ...stamp,
          }),
        )
      ).id;
    const place = (text: string, outcome: Parameters<typeof seedSkillResult>[1]["outcome"]) =>
      seedSkillResult(tx, { profileId, conversationId, text, outcome });
    const unshown = async (turnRowId: string) =>
      (
        await tx((trx) =>
          store.listUnshownNotices(trx, { kind: "skill_result", conversationId, turnRowId }),
        )
      ).map((result) => result.id);
    const mark = (messageId: string, ids: ReadonlyArray<string>) =>
      tx((trx) => store.markNoticesShown(trx, { messageId, ids }));
    return { conversationId, profileId, say, place, unshown, mark };
  }

  it("lists what no turn has shown, oldest first, with whose words it holds", async () => {
    const { conversationId, profileId, say, place, unshown } = await setup();
    const sent = await place("EUR 1.09", SENT);
    const lost = await place("EUR 1.10", { status: "failed", reason: "outcome_lost" });
    await place("EUR 1.11", null);
    const turnRowId = await say();

    expect(await unshown(turnRowId)).toEqual([sent, lost]);
    const [first] = await tx((trx) =>
      store.listUnshownNotices(trx, { kind: "skill_result", conversationId, turnRowId }),
    );
    expect(first).toEqual({
      id: sent,
      origin: { kind: "unclassed" },
      profile: { id: profileId, private: false },
    });
  });

  it("reads results with their text and whether a chat took them", async () => {
    const { place } = await setup();
    const sent = await place("EUR 1.09", SENT);
    const lost = await place("EUR 1.10", { status: "failed", reason: "outcome_lost" });

    const result = { subject: "rates", createdAt: expect.any(Date) };
    expect(await tx((trx) => store.getToldNotices(trx, [lost, sent]))).toEqual([
      { ...result, id: sent, text: "EUR 1.09", status: "sent" },
      { ...result, id: lost, text: "EUR 1.10", status: "failed" },
    ]);
  });

  it("gives a result to one turn, and to that turn again", async () => {
    const { say, place, unshown, mark } = await setup();
    const id = await place("EUR 1.09", SENT);
    const left = await place("EUR 1.10", SENT);
    const [first, second] = [await say(), await say()];

    await mark(first, [id]);
    await mark(second, [id]);

    expect(await unshown(first)).toEqual([id, left]);
    expect(await unshown(second)).toEqual([left]);
  });

  it("lists every one for the conversation's history, being sent or shown alike", async () => {
    const { conversationId, say, place, mark } = await setup();
    const shown = await place("EUR 1.09", SENT);
    const sending = await place("EUR 1.10", null);
    const messageId = await say();
    await mark(messageId, [shown]);

    expect(await tx((trx) => store.listPlacedNotices(trx, conversationId))).toEqual([
      { id: shown, skillName: "rates", text: "EUR 1.09" },
      { id: sending, skillName: "rates", text: "EUR 1.10" },
    ]);
  });

  it("lists a pipeline gate's news there though no chat took it, and no other kind", async () => {
    const { conversationId } = await setup();
    const placeKind = (kind: NoticeIdentity["kind"]) =>
      tx(async (trx) => {
        const { id } = await store.insertNotice(
          trx,
          { kind, key: `${kind}-key` },
          { status: "sending", conversationId, text: `${kind} text`, about: null },
        );
        await store.settleNotice(trx, id, { status: "failed", reason: "no_open_chat" });
        return id;
      });
    const gate = await placeKind("pipeline_gate");
    await placeKind("turn");

    expect(await tx((trx) => store.listPlacedNotices(trx, conversationId))).toEqual([
      { id: gate, skillName: null, text: "pipeline_gate text" },
    ]);
  });
});
