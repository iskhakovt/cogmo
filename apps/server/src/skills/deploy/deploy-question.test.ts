import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type {
  AnsweredFrom,
  AnswerQuestion,
  AnswerSource,
  QuestionOutcome,
} from "../../agent/question.js";
import type { AgentStore } from "../../agent/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import { deployFactsFixture, liveRegisterResult } from "../../test/skills-fixtures.js";
import type { SkillRunner } from "../runner.js";
import type { SkillDraftRow, SkillDraftStore } from "../store/drafts.js";
import type { SkillDeployRow, SkillRow, SkillStore } from "../store/index.js";
import { deployQuestion } from "./deploy-card.js";
import { type DeployAction, deployCode } from "./deploy-code.js";
import { deployQuestions } from "./deploy-question.js";
import type { DeployOutcome } from "./load-deploy-outcome.js";
import type { RegisterResult } from "./register-result.js";
import type { RolledBack } from "./rollback-deploy.js";

const DEPLOY = "019d0000-0000-7000-8000-000000000020";
const SKILL = "019d0000-0000-7000-8000-000000000021";
const FROM: AnswerSource = { identityId: "identity-1", conversationId: "conv-9" };
/** The owner, as the conversation of the chat they tapped in has them. */
const ORIGIN = {
  kind: "user",
  actor: { identityId: "identity-1", userId: "u-owner" },
  conversation: { userId: "u-owner", profileId: "profile-9" },
};

function makeDeployRow(overrides: Partial<SkillDeployRow> = {}): SkillDeployRow {
  return {
    id: DEPLOY,
    skillId: SKILL,
    gitSha: "abcdef0abcdef0abcdef0abcdef0abcdef0abcd0",
    priorGitSha: null,
    riskTier: "approve",
    status: "pending_approval",
    approvedBy: null,
    classifierLog: {
      classifier_version: "stub-0",
      risk_tier: "approve",
      declared_effects: [],
      detected_effects: [],
      declared_secrets: [],
      declared_dependencies: [],
      validation_errors: [],
      reasons: [],
      declared_network: null,
      toolchain_version: null,
      suppressions: [],
      tests: null,
    },
    schemas: { inputs: { type: "object", properties: {} }, outputs: null },
    createdAt: new Date("2026-05-01T00:00:00Z"),
    resolvedAt: null,
    restoresGitSha: null,
    reviewedGitSha: null,
    ...overrides,
  };
}

function setup(
  opts: { draftOf?: string; deploy?: SkillDeployRow | undefined; answeredFrom?: AnsweredFrom } = {},
) {
  const runner = mock<SkillRunner>();
  const skillStore = mock<Pick<SkillStore, "getDeployById" | "getSkillById">>();
  skillStore.getDeployById.mockResolvedValue("deploy" in opts ? opts.deploy : makeDeployRow());
  skillStore.getSkillById.mockResolvedValue(mock<SkillRow>({ id: SKILL, name: "echo" }));
  const draftStore = mock<Pick<SkillDraftStore, "getDraftAwaiting">>();
  draftStore.getDraftAwaiting.mockResolvedValue(
    opts.draftOf === undefined ? undefined : mock<SkillDraftRow>({ skillName: opts.draftOf }),
  );
  const agentStore = mock<Pick<AgentStore, "getConversation">>();
  agentStore.getConversation.mockImplementation(async (_tx, id) =>
    id === "conv-9"
      ? {
          id,
          userId: "u-owner",
          profileId: "profile-9",
          isPrivate: true,
          cooldownState: null,
          voiceMode: null,
        }
      : undefined,
  );
  const wake = vi.fn(async () => {});
  const answerers = deployQuestions({
    ownerUserId: "u-owner",
    runInTx: fakeRunInTx,
    skillRunner: runner,
    skillStore,
    draftStore,
    agentStore,
    relay: { wake },
    answeredFrom: opts.answeredFrom ?? "chat",
  });
  const answer: AnswerQuestion = (code, ...from) =>
    expectDefined(answerers.get(code.split(":")[0] ?? ""), "the answerer")(code, ...from);
  const tap = (action: DeployAction, id: string, source = FROM) =>
    answer(deployCode(id, action), "u-owner", source);
  return { runner, skillStore, wake, answer, tap };
}

const rejected = (...errors: string[]): RegisterResult => ({
  name: "echo",
  riskTier: "approve",
  status: "rejected",
  gitSha: "abc",
  errors,
});
const replaced = (text: unknown, toast: unknown = text): QuestionOutcome =>
  ({ toast, question: { kind: "replace", text } }) as QuestionOutcome;
const kept = (toast: unknown): QuestionOutcome =>
  ({ toast, question: { kind: "keep" } }) as QuestionOutcome;

describe("who may answer", () => {
  it.each(["approve", "deny", "disable", "rollback"])(
    "leaves %s to the installation's owner, and the buttons with it",
    async (action) => {
      const { runner, skillStore, answer } = setup();

      expect(await answer(`skill:${DEPLOY}:${action}`, "u-other", FROM)).toEqual(
        kept(expect.stringContaining("only the owner")),
      );

      expect(skillStore.getDeployById).not.toHaveBeenCalled();
      expect(runner.approveDeploy).not.toHaveBeenCalled();
      expect(runner.denyDeploy).not.toHaveBeenCalled();
      expect(runner.deregister).not.toHaveBeenCalled();
      expect(runner.rollbackDeploy).not.toHaveBeenCalled();
    },
  );

  it("reads no code it doesn't know", async () => {
    expect(await setup().answer("skill:x:approve", "u-owner", FROM)).toBeNull();
  });
});

describe("from a page, which lists pending deploys whole", () => {
  it("approves and denies, with no conversation to name", async () => {
    const { runner, tap } = setup({ answeredFrom: "page" });
    const page = { ...FROM, conversationId: null };
    runner.approveDeploy.mockResolvedValue(liveRegisterResult({}));
    runner.denyDeploy.mockResolvedValue(ok(undefined));

    expect((await tap("approve", DEPLOY, page))?.toast).toBe("Approved");
    expect((await tap("deny", DEPLOY, page))?.toast).toBe("Denied");
  });

  it.each([`skill2:${SKILL}:disable`, `skill2:${DEPLOY}:rollback`, `skill:${DEPLOY}:approve`])(
    "doesn't read %s, which no page shows",
    async (code) => {
      const { runner, answer } = setup({ answeredFrom: "page" });
      expect(await answer(code, "u-owner", FROM)).toBeNull();
      expect(runner.deregister).not.toHaveBeenCalled();
      expect(runner.rollbackDeploy).not.toHaveBeenCalled();
      expect(runner.approveDeploy).not.toHaveBeenCalled();
    },
  );
});

describe("Approve", () => {
  it("puts the deploy live as the owner, in the conversation of the chat", async () => {
    const { runner, tap } = setup();
    runner.approveDeploy.mockResolvedValue(liveRegisterResult({ gitSha: "1".repeat(40) }));

    expect(await tap("approve", DEPLOY)).toEqual(
      replaced("✅ Approved: 'echo' is now live (1111111).", "Approved"),
    );

    expect(runner.approveDeploy).toHaveBeenCalledExactlyOnceWith({
      pendingId: DEPLOY,
      origin: ORIGIN,
    });
  });

  describe("with a button of 4.2.0 or before, whose message may have been cut", () => {
    const pending = (description: string): DeployOutcome => ({
      status: "pending_approval",
      skillId: SKILL,
      deployId: DEPLOY,
      skillName: "echo",
      riskTier: "approve",
      gitSha: "abc1234",
      facts: { ...deployFactsFixture(), description },
    });
    const OLD = `skill:${DEPLOY}:approve`;

    it("approves one that its message showed whole", async () => {
      const { runner, answer } = setup();
      runner.loadDeployOutcome.mockResolvedValue(pending("Echoes."));
      runner.approveDeploy.mockResolvedValue(liveRegisterResult({}));
      expect((await answer(OLD, "u-owner", FROM))?.toast).toBe("Approved");
    });

    // 3,900 characters fit one message today; older wording around them didn't.
    it.each([3_900, 5_000])(
      "asks about one of %i again, whole, and approves nothing",
      async (n) => {
        const { runner, answer } = setup();
        const long = pending("x".repeat(n));
        runner.loadDeployOutcome.mockResolvedValue(long);

        expect((await answer(OLD, "u-owner", FROM))?.question).toEqual({
          kind: "ask",
          text: expect.stringContaining("wasn't approved"),
          asked: deployQuestion(long),
        });
        expect(runner.approveDeploy).not.toHaveBeenCalled();
      },
    );
  });

  it("keeps an older button, and approves nothing, when the version can't be read", async () => {
    const { runner, answer } = setup();
    runner.loadDeployOutcome.mockRejectedValue(new Error("no such commit"));
    expect(await answer(`skill:${DEPLOY}:approve`, "u-owner", FROM)).toEqual(
      kept(expect.stringContaining("couldn't be read")),
    );
    expect(runner.approveDeploy).not.toHaveBeenCalled();
  });

  it("takes no profile from a chat with no session", async () => {
    const { runner, tap } = setup();
    runner.approveDeploy.mockResolvedValue(liveRegisterResult({}));

    await tap("approve", DEPLOY, { ...FROM, conversationId: null });

    expect(runner.approveDeploy).toHaveBeenCalledExactlyOnceWith({
      pendingId: DEPLOY,
      origin: { ...ORIGIN, conversation: null },
    });
  });

  it.each([
    ["gone", undefined, /^Skill deploy 019d0000… not found\.$/],
    ["decided already", makeDeployRow({ status: "live" }), /\(status: live\)/],
  ])("ends the question for a deploy that is %s", async (_case, deploy, text) => {
    const { runner, tap } = setup({ deploy });
    const said = expect.stringMatching(text);
    expect(await tap("approve", DEPLOY)).toEqual(replaced(said));
    expect(runner.approveDeploy).not.toHaveBeenCalled();
  });

  it.each([
    ["deploy_not_pending: status is 'denied'", /\(status: denied\)/],
    ["deploy_not_found: x", /not found/],
  ])("ends it too when the runner finds %s", async (reason, text) => {
    const { runner, tap } = setup();
    runner.approveDeploy.mockResolvedValue(rejected(reason));
    expect(await tap("approve", DEPLOY)).toEqual(replaced(expect.stringMatching(text)));
  });

  it("keeps the buttons when the runner refuses, and says why", async () => {
    const { runner, tap } = setup();
    runner.approveDeploy.mockResolvedValue(rejected("lockfile_stale", "more"));
    expect(await tap("approve", DEPLOY)).toEqual(kept("Approve failed: lockfile_stale"));
  });

  it("keeps them for a result no approve should have", async () => {
    const { runner, tap } = setup();
    const noOp: RegisterResult = {
      name: "echo",
      riskTier: "approve",
      status: "no_op",
      gitSha: "a",
    };
    runner.approveDeploy.mockResolvedValue(noOp);
    expect(await tap("approve", DEPLOY)).toEqual(kept(expect.stringContaining("no_op")));
  });

  it.each([
    ["a draft's", "echo", /Tap Deny, then Retry on the draft's card/],
    ["any other", undefined, /non_fast_forward_at_approve_time$/],
  ])("once main has moved, says what to do with %s deploy", async (_whose, draftOf, advice) => {
    const { runner, tap } = setup({ ...(draftOf !== undefined && { draftOf }) });
    runner.approveDeploy.mockResolvedValue(rejected("non_fast_forward_at_approve_time"));
    expect(await tap("approve", DEPLOY)).toEqual(kept(expect.stringMatching(advice)));
  });
});

describe("Deny", () => {
  it("turns the deploy down", async () => {
    const { runner, wake, tap } = setup();
    runner.denyDeploy.mockResolvedValue(ok(undefined));
    expect(await tap("deny", DEPLOY)).toEqual(
      replaced("❌ Deploy denied — main did not move. Register again to retry.", "Denied"),
    );
    expect(runner.denyDeploy).toHaveBeenCalledExactlyOnceWith({ pendingId: DEPLOY });
    expect(wake).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: "not_found", pendingId: DEPLOY } as const, /not found/],
    [{ kind: "not_pending", pendingId: DEPLOY, status: "denied" } as const, /\(status: denied\)/],
  ])("ends the question after %o", async (error, text) => {
    const { runner, tap } = setup();
    runner.denyDeploy.mockResolvedValue(err(error));
    expect(await tap("deny", DEPLOY)).toEqual(replaced(expect.stringMatching(text)));
  });
});

it("hurries the wake of a draft that waits on the deploy, whichever way it is decided", async () => {
  const { runner, wake, tap } = setup({ draftOf: "echo" });
  runner.approveDeploy.mockResolvedValue(liveRegisterResult({}));
  runner.denyDeploy.mockResolvedValue(ok(undefined));

  await tap("approve", DEPLOY);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(await tap("deny", DEPLOY)).toEqual(
    replaced("❌ Turned down this version of echo. The draft keeps its code.", "Denied"),
  );
  expect(wake).toHaveBeenCalledTimes(2);
});

describe("Disable", () => {
  it("disables the skill the id names, and says how to undo it", async () => {
    const { runner, tap } = setup();
    runner.deregister.mockResolvedValue({ kind: "deregistered", name: "echo" });
    expect(await tap("disable", SKILL)).toEqual(
      replaced("🚫 Skill echo disabled. /enable echo re-enables it.", "Disabled"),
    );
    expect(runner.deregister).toHaveBeenCalledExactlyOnceWith({ name: "echo" });
  });

  it("ends the question for a skill that is gone, before or as it is disabled", async () => {
    const before = setup();
    before.skillStore.getSkillById.mockResolvedValue(undefined);
    expect(await before.tap("disable", SKILL)).toEqual(
      replaced(expect.stringContaining("no longer exists")),
    );
    expect(before.runner.deregister).not.toHaveBeenCalled();

    const during = setup();
    during.runner.deregister.mockResolvedValue({
      kind: "rejected",
      reason: "not_found",
      name: "echo",
    });
    expect(await during.tap("disable", SKILL)).toEqual(
      replaced(expect.stringContaining('No skill named "echo"')),
    );
  });
});

describe("Roll back", () => {
  const BACK = { skillName: "echo", restoredGitSha: "a".repeat(40), gitSha: "b".repeat(40) };
  const TEXT = "↩️ Rolled back echo to aaaaaaa (now live at bbbbbbb).";

  it.each<[RolledBack, string, string]>([
    [{ kind: "restored", ...BACK }, TEXT, "Rolled back"],
    [{ kind: "already_rolled_back", ...BACK }, TEXT, "Already rolled back"],
    [
      {
        kind: "unchanged",
        skillName: "echo",
        restoredGitSha: "a".repeat(40),
        gitSha: "a".repeat(40),
      },
      "↩️ echo already runs aaaaaaa.",
      "Already live",
    ],
  ])("answers $kind, as the owner", async (result, text, toast) => {
    const { runner, tap } = setup();
    runner.rollbackDeploy.mockResolvedValue(ok(result));
    expect(await tap("rollback", DEPLOY)).toEqual(replaced(text, toast));
    expect(runner.rollbackDeploy).toHaveBeenCalledExactlyOnceWith({
      deployId: DEPLOY,
      origin: ORIGIN,
    });
  });

  it.each([
    [{ kind: "not_found" } as const, replaced(expect.stringContaining("not found"))],
    [{ kind: "superseded" } as const, replaced(expect.stringContaining("replaced this version"))],
    [{ kind: "not_an_edit" } as const, kept(expect.stringContaining("did not go live"))],
    [{ kind: "refused", reason: "main_moved" } as const, kept("Roll back failed: main_moved")],
  ])("after %o", async (error, outcome) => {
    const { runner, tap } = setup();
    runner.rollbackDeploy.mockResolvedValue(err(error));
    expect(await tap("rollback", DEPLOY)).toEqual(outcome);
  });
});
