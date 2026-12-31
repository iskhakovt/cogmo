import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { activateShownVersion } from "./activate-shown-version.js";
import { activationRequest } from "./activation-request.js";
import { DrizzlePipelineStore } from "./store/index.js";
import { validPipelineDefinition } from "./test-fixtures.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzlePipelineStore();
const agentStore = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const createUser = async () => (await tx((trx) => agentStore.createUser(trx))).id;

const define = (userId: string) =>
  tx((trx) =>
    store.insertDefinition(trx, {
      userId,
      name: "issue-to-pr",
      sourceText: "source",
      compiled: validPipelineDefinition(),
    }),
  );

const activeVersion = async (userId: string) =>
  (await tx((trx) => store.getActiveDefinition(trx, userId, "issue-to-pr")))?.version;

const activate = (userId: string, { definitionId, token }: ReturnType<typeof activationRequest>) =>
  activateShownVersion({ runInTx: tx, store }, { userId, definitionId, token });

/** The first version, before any is active. */
const ONLY = { latestVersion: 1, activeVersion: null };

describe("activateShownVersion", () => {
  it("activates the version shown, and again without a change", async () => {
    const userId = await createUser();
    const shown = activationRequest(await define(userId), ONLY);

    for (const _tap of ["first", "second"]) {
      expect((await activate(userId, shown))._unsafeUnwrap()).toEqual({
        name: "issue-to-pr",
        version: 1,
      });
    }
    expect(await activeVersion(userId)).toBe(1);
  });

  it("refuses a preview shown before another version was defined", async () => {
    const userId = await createUser();
    const shown = activationRequest(await define(userId), ONLY);
    await define(userId);

    expect((await activate(userId, shown))._unsafeUnwrapErr()).toEqual({
      kind: "outdated_preview",
      name: "issue-to-pr",
    });
    expect(await activeVersion(userId)).toBeUndefined();
  });

  it("goes back to an earlier version whose preview was shown after the latest was defined", async () => {
    const userId = await createUser();
    const v1 = await define(userId);
    const v2 = await define(userId);
    await activate(userId, activationRequest(v2, { latestVersion: 2, activeVersion: null }));

    expect(
      (
        await activate(userId, activationRequest(v1, { latestVersion: 2, activeVersion: 2 }))
      ).isOk(),
    ).toBe(true);
    expect(await activeVersion(userId)).toBe(1);
  });

  it("doesn't let an accepted tap that is delivered again undo a later activation", async () => {
    const userId = await createUser();
    const v1 = activationRequest(await define(userId), { latestVersion: 2, activeVersion: null });
    const v2 = await define(userId);
    await activate(userId, v1);
    await activate(userId, activationRequest(v2, { latestVersion: 2, activeVersion: 1 }));

    expect((await activate(userId, v1))._unsafeUnwrapErr().kind).toBe("outdated_preview");
    expect(await activeVersion(userId)).toBe(2);
  });

  it("refuses a preview that reads differently from the stored definition", async () => {
    const userId = await createUser();
    const row = await define(userId);
    const other = activationRequest(
      { ...row, compiled: { ...row.compiled, stages: row.compiled.stages.slice(0, 1) } },
      ONLY,
    );
    expect((await activate(userId, other))._unsafeUnwrapErr().kind).toBe("outdated_preview");
    expect(await activeVersion(userId)).toBeUndefined();
  });

  it("finds no definition of another user", async () => {
    const shown = activationRequest(await define(await createUser()), ONLY);
    expect((await activate(await createUser(), shown))._unsafeUnwrapErr()).toEqual({
      kind: "not_found",
    });
  });
});
