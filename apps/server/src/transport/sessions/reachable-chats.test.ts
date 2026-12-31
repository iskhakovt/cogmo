import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { someoneThere } from "../../test/someone-there.js";
import { DrizzleTransportStore } from "../store/index.js";
import { findReachableChats } from "./reachable-chats.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterAll(async () => {
  await close();
});
beforeEach(async () => {
  await truncateAll(db);
});

/** A user with one conversation, whose chats each test opens. */
async function openUser() {
  const { userId, profileId, conversationId } = await seedConversation(tx);
  return {
    /** Opens a chat on the conversation at `address`, of a channel of its own. */
    async show(type: string, address: string): Promise<string> {
      return tx(async (trx) => {
        const existing = await store.getChannelByType(trx, type);
        const channel =
          existing ??
          (await store.createChannel(trx, { type, credentials: {}, identityMode: "fixed" }));
        const { session } = await store.swapSession(trx, channel.id, address, {
          conversationId,
          receive: type === "web" ? "all" : "routed",
        });
        return session.id;
      });
    },
    async reachable(isTabOpen: (address: string) => boolean): Promise<string[]> {
      const deps = { transportStore: store, isSomeoneThere: someoneThere(isTabOpen) };
      const chats = await tx((trx) => findReachableChats(deps, trx, { userId, profileId }));
      return chats.map((chat) => chat.platformAddress).sort();
    },
  };
}

describe.each([
  { tabs: "open", isTabOpen: () => true },
  { tabs: "closed", isTabOpen: () => false },
])("with every tab $tabs", ({ isTabOpen }) => {
  it("leaves Web UI tabs out while another channel reaches the user", async () => {
    const user = await openUser();
    await user.show("web", "tab-1");
    expect(await user.reachable(isTabOpen)).toEqual(["tab-1"]);

    const chat = await user.show("telegram", "42");
    expect(await user.reachable(isTabOpen)).toEqual(["42"]);

    await tx((trx) => store.closeSession(trx, chat));
    expect(await user.reachable(isTabOpen)).toEqual(["42"]);
  });

  it("keeps the tabs of a user whose only other address is a Direct one no client reads", async () => {
    const user = await openUser();
    await user.show("web", "tab-1");
    await user.show("direct", "local");
    expect(await user.reachable(isTabOpen)).toEqual(["local", "tab-1"]);

    const { id: client } = expectOk(
      await tx((trx) => store.insertDirectClient(trx, { name: "laptop", tokenHash: "hash" })),
    );
    await user.show("direct", `${client}/main`);
    expect(await user.reachable(isTabOpen)).toEqual([`${client}/main`, "local"].sort());
  });
});
