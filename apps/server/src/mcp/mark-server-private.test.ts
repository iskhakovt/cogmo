import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import { expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { markServerPrivate } from "./mark-server-private.js";
import { DrizzleMcpStore } from "./store/index.js";

let db: Database;
let runInTx: Transactor;
let close: () => Promise<void>;
let userId: string;
const agentStore = new DrizzleAgentStore();
const mcpStore = new DrizzleMcpStore();

beforeAll(async () => {
  ({ db, tx: runInTx, close } = await createTestDatabase());
});
beforeEach(async () => {
  await truncateAll(db);
  userId = (await runInTx((tx) => agentStore.createUser(tx))).id;
});
afterAll(() => close());

async function profile(name: string, toolSet: string[], opts: { private: boolean }) {
  await runInTx(async (tx) => {
    const created = await agentStore.createProfile(tx, {
      userId,
      name,
      basePrompt: "p",
      model: "m",
      toolSet,
    });
    if (opts.private) await agentStore.markProfilePrivate(tx, expectOk(created).id);
  });
}

async function server(name: string, tools: string[]) {
  await runInTx(async (tx) => {
    const { id } = await mcpStore.addServer(tx, {
      name,
      config: { transport: "http", url: `https://${name}.example/mcp`, headers: {} },
      enabled: true,
    });
    for (const toolName of tools) {
      await mcpStore.upsertToolPin(tx, {
        serverId: id,
        toolName,
        schemaHash: "h",
        schemaSnapshot: { description: "d", inputSchema: {} },
        approvalStatus: "approved",
      });
    }
  });
}

const mark = (name: string) =>
  markServerPrivate({ runInTx, agentStore, mcpStore }, { userId, name });
const isPrivate = async (name: string) =>
  (await runInTx((tx) => mcpStore.getServerByName(tx, name)))?.private;

describe("markServerPrivate", () => {
  it("marks the named server and no other, and a repeat changes nothing", async () => {
    await server("mail", []);
    await server("github", []);

    expect(expectOk(await mark("mail")).marked).toBe(true);
    expect(await isPrivate("mail")).toBe(true);
    expect(await isPrivate("github")).toBe(false);

    expect(expectOk(await mark("mail")).marked).toBe(false);
    expect(await isPrivate("mail")).toBe(true);
  });

  it("names the profiles that keep the tools and those that don't", async () => {
    await server("mail", ["read"]);
    await profile("chat", ["*"], { private: false });
    await profile("search", ["web_search"], { private: false });
    await profile("post", ["mcp__mail__*"], { private: true });
    await profile("notes", ["*"], { private: true });

    const { offeredTo, withheldFrom } = expectOk(await mark("mail"));

    expect(offeredTo.map((p) => p.name)).toEqual(["post"]);
    expect(withheldFrom.map((p) => p.name)).toEqual(["chat"]);
  });

  it("names a profile that spells out a server with no tools yet", async () => {
    await server("mail", []);
    await profile("post", ["mcp__mail__*"], { private: false });

    const { offeredTo, withheldFrom } = expectOk(await mark("mail"));

    expect(offeredTo).toEqual([]);
    expect(withheldFrom.map((p) => p.name)).toEqual(["post"]);
  });

  it("marks the server whatever another profile's tool set holds", async () => {
    await server("mail", ["read"]);
    await profile("odd", [""], { private: false });

    expect(expectOk(await mark("mail")).withheldFrom).toEqual([]);
    expect(await isPrivate("mail")).toBe(true);
  });

  it("refuses a name no server has, giving those there are", async () => {
    await server("mail", []);
    expect((await mark("male"))._unsafeUnwrapErr()).toEqual({
      kind: "unknown_server",
      known: ["mail"],
    });
  });
});
