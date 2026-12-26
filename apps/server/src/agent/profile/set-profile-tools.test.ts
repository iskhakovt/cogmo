import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { setProfileTools } from "./set-profile-tools.js";

let db: Database;
let runInTx: Transactor;
let close: () => Promise<void>;
let userId: string;

const agentStore = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx: runInTx, close } = await createTestDatabase());
});
beforeEach(async () => {
  await truncateAll(db);
  userId = (await runInTx((tx) => agentStore.createUser(tx))).id;
});
afterAll(() => close());

async function profile(owner: string | null, name: string) {
  const created = await runInTx((tx) =>
    agentStore.createProfile(tx, {
      userId: owner,
      name,
      basePrompt: "p",
      model: "m",
      toolSet: ["*"],
    }),
  );
  return created._unsafeUnwrap().id;
}
const toolSetOf = async (id: string) =>
  (await runInTx((tx) => agentStore.getProfile(tx, id)))?.toolSet;
const set = (nameOrId: string, toolSet: string[]) =>
  setProfileTools({ runInTx, agentStore }, { userId, nameOrId, toolSet });

describe("setProfileTools", () => {
  it("replaces the named profile's tool set and no other's", async () => {
    const org = await profile(null, "default");
    const own = await profile(userId, "research");

    expect((await set("research", ["web_search"])).isOk()).toBe(true);

    expect(await toolSetOf(own)).toEqual(["web_search"]);
    expect(await toolSetOf(org)).toEqual(["*"]);
  });

  it("reaches an org profile, and empties a tool set", async () => {
    const org = await profile(null, "default");
    expect((await set("default", [])).isOk()).toBe(true);
    expect(await toolSetOf(org)).toEqual([]);
  });

  it("changes nothing when the profile isn't found", async () => {
    const org = await profile(null, "assistant");
    expect((await set("asistant", []))._unsafeUnwrapErr()).toMatchObject({
      kind: "unknown_profile",
    });
    expect(await toolSetOf(org)).toEqual(["*"]);
  });
});
