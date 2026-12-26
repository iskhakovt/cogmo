import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { markProfilePrivate } from "./mark-profile-private.js";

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
  await profile("default");
});
afterAll(() => close());

async function profile(name: string): Promise<string> {
  const created = await runInTx((tx) =>
    agentStore.createProfile(tx, { userId, name, basePrompt: "p", model: "m", toolSet: [] }),
  );
  return created._unsafeUnwrap().id;
}
const isPrivate = async (id: string) =>
  (await runInTx((tx) => agentStore.getProfile(tx, id)))?.private;
const mark = (nameOrId: string, opts: { apply: boolean }) =>
  markProfilePrivate({ runInTx, agentStore }, { userId, nameOrId, ...opts });

describe("markProfilePrivate", () => {
  it("marks the profile, and a repeat changes nothing", async () => {
    const id = await profile("mail");
    expect(await isPrivate(id)).toBe(false);

    expect((await mark("mail", { apply: true }))._unsafeUnwrap().kind).toBe("marked");
    expect(await isPrivate(id)).toBe(true);
    expect((await mark("mail", { apply: true }))._unsafeUnwrap().kind).toBe("already_private");
    expect((await mark("mail", { apply: false }))._unsafeUnwrap().kind).toBe("already_private");
    expect(await isPrivate(id)).toBe(true);
  });

  it("writes nothing without apply", async () => {
    const id = await profile("mail");
    expect((await mark("mail", { apply: false }))._unsafeUnwrap()).toMatchObject({
      kind: "would_mark",
      profile: { id },
    });
    expect(await isPrivate(id)).toBe(false);
  });

  it("refuses the default profile, and an unknown one", async () => {
    expect((await mark("default", { apply: true }))._unsafeUnwrapErr()).toEqual({
      kind: "default_profile",
    });
    expect((await mark("male", { apply: true }))._unsafeUnwrapErr()).toMatchObject({
      kind: "unknown_profile",
    });
  });
});
