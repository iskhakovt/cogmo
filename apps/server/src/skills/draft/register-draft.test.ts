import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { Database, Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { codingRepoRow, codingTaskRow } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedDraft, seedUser } from "../../test/skill-drafts.js";
import type { RegisterDraftCommitResult } from "../deploy/register-draft-commit.js";
import type { SkillRunner } from "../runner.js";
import { DrizzleSkillDraftStore, type SkillDraftRow } from "../store/drafts.js";
import { registerDraft } from "./register-draft.js";

const execFileP = promisify(execFile);
const LIVE = new AbortController().signal;
const TASK = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const REGISTERING = { status: "registering", taskId: TASK } as const;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let draft: SkillDraftRow;
let root: string;
/** A remote with one commit, and the bare skills repo it is fetched into. */
let remote: string;
let sha: string;
const draftStore = new DrizzleSkillDraftStore();
const register = vi.fn<SkillRunner["registerDraft"]>();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  root = await mkdtemp(join(tmpdir(), "cogmo-register-draft-"));
  remote = join(root, "remote");
  await execFileP("git", ["init", "-q", "--initial-branch=main", remote]);
  const identity = ["-c", "user.name=t", "-c", "user.email=t@cogmo", "-c", "commit.gpgsign=false"];
  await execFileP("git", ["-C", remote, ...identity, "commit", "-q", "--allow-empty", "-m", "i"]);
  sha = (await execFileP("git", ["-C", remote, "rev-parse", "HEAD"])).stdout.trim();
  await execFileP("git", ["init", "-q", "--bare", join(root, "skills.git")]);
});
beforeEach(async () => {
  draft = await seedDraft(tx, await seedUser(db), { state: REGISTERING });
});
afterEach(async () => {
  register.mockReset();
  await truncateAll(db);
});
afterAll(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

const read = async () =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, draft.id)), "draft");

function run(commitSha = sha) {
  const codingStore = mock<CodingStore>();
  codingStore.getTask.mockResolvedValue(
    codingTaskRow({ id: TASK, publishedCommit: { commitSha, treeSha: "0".repeat(40) } }),
  );
  codingStore.getRepoById.mockResolvedValue(codingRepoRow({ remoteUrl: remote }));
  return registerDraft(
    {
      runInTx: tx,
      draftStore,
      codingStore,
      secretsStore: mock<SecretsStore>(),
      skillsRepoPath: join(root, "skills.git"),
      skillRunner: { registerDraft: register },
    },
    draft.id,
    LIVE,
  );
}

describe("registerDraft", () => {
  it("registers the task's own commit, held to the approved manifest", async () => {
    register.mockResolvedValue({ kind: "filed", deployId: "d" });

    expect(await run()).toBe("filed");

    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ sha, taskId: TASK, approved: draft.spec.manifest }),
    );
    expect(register.mock.calls[0]?.[0].draft).toMatchObject({
      id: draft.id,
      status: "registering",
      parkSeq: 0,
      attempt: 0,
    });
  });

  it("runs no check for a draft an earlier attempt moved", async () => {
    await tx((trx) =>
      draftStore.transitionDraft(trx, draft, {
        state: {
          status: "awaiting_approval",
          taskId: TASK,
          deployId: TASK,
          cardPostedAt: null,
        },
      }),
    );
    expect(await run()).toBe("stale");
    expect(register).not.toHaveBeenCalled();
  });

  const again = (findings: string[]) => ({ status: "authoring", taskId: null, findings });
  it.each<[RegisterDraftCommitResult, string, unknown]>([
    [
      { kind: "refused", findings: ["spec_drift: network"] },
      "checks_refused",
      again(["spec_drift: network"]),
    ],
    [{ kind: "main_moved" }, "main_moved", again([])],
    [{ kind: "unavailable", detail: "index down" }, "register_unavailable", REGISTERING],
    [{ kind: "skill_exists" }, "skill_exists", null],
  ])("stops the draft at %j", async (result, blockedReason, retry) => {
    register.mockResolvedValue(result);

    expect(await run()).toBe("parked");

    expect(await read()).toMatchObject({
      status: "blocked",
      blockedReason,
      state: { taskId: TASK, retry, cardPostedAt: null },
    });
  });

  it("stops the draft, to try again, when the commit can't be fetched", async () => {
    expect(await run("c".repeat(40))).toBe("parked");
    expect(await read()).toMatchObject({
      blockedReason: "commit_unavailable",
      state: { retry: REGISTERING },
    });
    expect(register).not.toHaveBeenCalled();
  });

  it("answers stale when the draft moved while register ran", async () => {
    register.mockImplementation(async () => {
      await tx((trx) => draftStore.transitionDraft(trx, draft, { state: { status: "abandoned" } }));
      return { kind: "main_moved" };
    });
    expect(await run()).toBe("stale");
    expect((await read()).status).toBe("abandoned");
  });
});
