/** A notice's one send, over the real store, with the process dying at each border. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleAgentStore, type NoticeIdentity } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { findNotice, giveUpNotice, type Placement, sendNotice } from "./send-notice.js";

const NOTICE: NoticeIdentity = { kind: "skill_result", key: "skill-result:run-1" };
const SENT = { status: "sent", reason: null };
const LOST = { status: "failed", reason: "outcome_lost" };

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const agentStore = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

async function setup() {
  const { profileId, conversationId } = await seedConversation(tx);
  /** What the chat has. */
  const chat: string[] = [];
  const send = vi.fn(async () => {
    chat.push("the text");
    return { status: "sent" } as const;
  });
  const place = vi.fn(
    async (): Promise<Placement> => ({
      kind: "send",
      notice: {
        status: "sending",
        conversationId,
        text: "the text",
        about: { subject: "rates", profileId },
      },
      send,
    }),
  );
  const deps = { runInTx: tx, agentStore };
  /** A process that dies in its `n`-th transaction, before it commits. */
  const dyingIn = (n: number) => {
    let transactions = 0;
    const runInTx: Transactor = (cb) =>
      tx(async (trx) => {
        const result = await cb(trx);
        transactions += 1;
        if (transactions === n) throw new Error("the process died");
        return result;
      });
    return { runInTx, agentStore };
  };
  return { chat, send, place, deps, dyingIn };
}

describe("sendNotice", () => {
  it("is sent by the next attempt when the process dies before the claim commits", async () => {
    const { chat, place, deps, dyingIn } = await setup();
    await expect(sendNotice(dyingIn(1), NOTICE, place)).rejects.toThrow("the process died");
    expect(chat).toEqual([]);

    expect(await sendNotice(deps, NOTICE, place)).toEqual(SENT);

    expect(chat).toEqual(["the text"]);
  });

  it("is lost, and never sent, when the process dies between the claim and the send", async () => {
    const { chat, send, place, deps } = await setup();
    send.mockRejectedValueOnce(new Error("the process died"));
    await expect(sendNotice(deps, NOTICE, place)).rejects.toThrow("the process died");

    expect(await sendNotice(deps, NOTICE, place)).toEqual(LOST);

    expect(chat).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("isn't sent twice when the process dies after the send and before its record", async () => {
    const { chat, place, deps, dyingIn } = await setup();
    await expect(sendNotice(dyingIn(2), NOTICE, place)).rejects.toThrow("the process died");
    expect(chat).toEqual(["the text"]);

    expect(await sendNotice(deps, NOTICE, place)).toEqual(LOST);

    expect(chat).toEqual(["the text"]);
  });

  it("places again what the placement asks to decide again, having written nothing", async () => {
    const { chat, place, deps } = await setup();
    place.mockResolvedValueOnce({ kind: "again" });

    expect(await sendNotice(deps, NOTICE, place)).toEqual(SENT);

    expect(chat).toEqual(["the text"]);
    expect(place).toHaveBeenCalledTimes(2);
  });
});

describe("findNotice", () => {
  it("knows nothing of a notice never placed, and settles one left being sent", async () => {
    const { send, place, deps } = await setup();
    expect(await findNotice(deps, NOTICE)).toBeUndefined();
    send.mockRejectedValueOnce(new Error("the process died"));
    await expect(sendNotice(deps, NOTICE, place)).rejects.toThrow("the process died");

    expect(await findNotice(deps, NOTICE)).toEqual(LOST);
  });
});

describe("giveUpNotice", () => {
  it("records what was never placed, which a late attempt then doesn't send", async () => {
    const { chat, place, deps } = await setup();

    const gaveUp = { status: "skipped", reason: "not_placed" };
    expect(await giveUpNotice(deps, NOTICE)).toEqual(gaveUp);
    expect(await sendNotice(deps, NOTICE, place)).toEqual(gaveUp);

    expect(chat).toEqual([]);
  });

  it("leaves a notice that was sent as it is", async () => {
    const { place, deps } = await setup();
    await sendNotice(deps, NOTICE, place);
    expect(await giveUpNotice(deps, NOTICE)).toEqual(SENT);
  });
});
