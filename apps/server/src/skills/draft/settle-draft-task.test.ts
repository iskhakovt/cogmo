import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzleCodingStore } from "../../agent/coding/store/index.js";
import type { CodingTaskFailureReason } from "../../agent/coding/types.js";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedDraftTask, seedSkillsRepo, seedUser } from "../../test/skill-drafts.js";
import {
  DrizzleSkillDraftStore,
  type SkillDraftBlockedReason,
  type SkillDraftRow,
} from "../store/drafts.js";
import { settleDraftTask } from "./settle-draft-task.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let draft: SkillDraftRow;
let taskId: string;
const draftStore = new DrizzleSkillDraftStore();
const codingStore = new DrizzleCodingStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(async () => {
  const repoId = await seedSkillsRepo(tx);
  const approved = await seedDraft(tx, await seedUser(db), {
    state: { status: "authoring", taskId: null, findings: [] },
  });
  taskId = await seedDraftTask(tx, repoId, approved.id, 1);
  await tx((trx) =>
    draftStore.transitionDraft(
      trx,
      approved,
      { state: { status: "authoring", taskId, findings: ["told before"] } },
      { attempt: 1 },
    ),
  );
  draft = await read(approved.id);
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");
const settle = () => settleDraftTask({ runInTx: tx, draftStore, codingStore }, draft.id);
const fail = (reason: CodingTaskFailureReason, detail: string) =>
  tx((trx) => codingStore.failTaskIfNonTerminal(trx, taskId, { reason, detail }));

describe("settleDraftTask", () => {
  it.each(["queued", "executing", "pushed"] as const)(
    "leaves the draft with a task that is %s",
    async (status) => {
      await parkCodingTaskAt(tx, codingStore, taskId, status);
      expect(await settle()).toBe("running");
      expect(await read(draft.id)).toEqual(draft);
    },
  );

  it("goes on to register once the PR is open, and a repeat moves nothing", async () => {
    await parkCodingTaskAt(tx, codingStore, taskId, "pr_open");

    expect(await settle()).toBe("moved");
    const moved = await read(draft.id);
    expect(moved.state).toEqual({ status: "registering", taskId });

    expect(await settle()).toBe("stale");
    expect(await read(draft.id)).toEqual(moved);
  });

  it("stops at a cancelled task, keeping what the next is told", async () => {
    await parkCodingTaskAt(tx, codingStore, taskId, "cancelled");

    expect(await settle()).toBe("moved");

    expect(await read(draft.id)).toMatchObject({
      status: "blocked",
      blockedReason: "task_cancelled",
      parkSeq: 1,
      state: {
        taskId,
        retry: { status: "authoring", taskId: null, findings: ["told before"] },
        cardPostedAt: null,
      },
    });
  });

  it.each<[CodingTaskFailureReason, SkillDraftBlockedReason, string[]]>([
    ["verify_failed", "checks_refused", ["the output"]],
    ["verify_timed_out", "checks_refused", ["the output"]],
    ["install_failed", "checks_refused", ["the output"]],
    ["presubmit_refused", "checks_refused", ["entrypoint: none", "spec_drift: tier"]],
    ["presubmit_stale_base", "main_moved", ["told before"]],
    ["usage_limited", "task_failed", ["told before"]],
    ["run_terminated", "task_failed", ["told before"]],
  ])("stops at a task that ended %s as %s", async (reason, blockedReason, findings) => {
    await fail(
      reason,
      reason === "presubmit_refused" ? "entrypoint: none\nspec_drift: tier" : "the output",
    );

    expect(await settle()).toBe("moved");

    expect(await read(draft.id)).toMatchObject({
      blockedReason,
      state: { taskId, retry: { status: "authoring", taskId: null, findings } },
    });
  });
});
