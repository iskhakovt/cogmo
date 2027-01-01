/**
 * `Transport.skills.{list, disable, enable}` — operator-facing skill
 * lifecycle surface used by `/skills`, `/disable`, `/enable` in the
 * Telegram adapter. Identity check, error mapping, and idempotency are
 * the meaningful contracts; the underlying SkillRunner / SkillStore are
 * mocked.
 */

import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import { MORE_THAN_SHOWN_AT_APPROVE } from "../../skills/deploy/approve.js";
import type {
  DeregisterResult,
  EnableResult,
  SkillRunner,
  SkillSummary,
} from "../../skills/runner.js";
import type { SkillDraftRow, SkillDraftStore } from "../../skills/store/drafts.js";
import type { SkillDeployRow, SkillRow, SkillStore } from "../../skills/store/index.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import { liveRegisterResult } from "../../test/skills-fixtures.js";
import type { ActiveSession, TransportStore } from "../store/index.js";
import type { TransportError } from "../transport-error.js";
import { createSkills, type SkillsNamespace } from "./skills.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const KNOWN_HANDLE = "tg-987";
const UNKNOWN_HANDLE = "tg-impostor";
/** Another person the channel admits, as a user of their own. */
const OTHER_HANDLE = "tg-other";
const USER_ID = "019d0000-0000-7000-8000-000000000001";
const IDENTITY_ID = "019d0000-0000-7000-8000-000000000011";
const OTHER_USER_ID = "019d0000-0000-7000-8000-000000000002";
/** The chat the approval keyboard was tapped in. */
const CHAT = "chat-42";

function makeTransportStore(): TransportStore {
  const ts = mockTransportStore();
  // Impostors fall through to `undefined`.
  const identities: Record<string, { identityId: string; userId: string }> = {
    [KNOWN_HANDLE]: { identityId: IDENTITY_ID, userId: USER_ID },
    [OTHER_HANDLE]: { identityId: "identity-other", userId: OTHER_USER_ID },
  };
  vi.mocked(ts.resolveUser).mockImplementation(async (_tx, _channelId, handle) => {
    const identity = identities[handle];
    return identity && { userId: identity.userId };
  });
  vi.mocked(ts.resolveIdentity).mockImplementation(
    async (_tx, _channelId, handle) => identities[handle],
  );
  return ts;
}

/** The chat's active session, on conversation `conversationId`. */
function chatSession(conversationId: string): ActiveSession {
  return {
    id: "session-1",
    channelId: "ch-1",
    platformAddress: CHAT,
    conversationId,
    status: "active",
    receive: "routed",
    openedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

function conversationOf(userId: string, profileId: string) {
  return {
    id: "conv-9",
    userId,
    profileId,
    isPrivate: true,
    cooldownState: null,
    voiceMode: null,
  };
}

const OWNER_ONLY = {
  code: "access_denied",
  reason: "only the owner of this installation can decide this",
};

/** A chat that shows every deploy whole. */
const shownWhole = () => true;

function makeSkills(opts: {
  runner?: SkillRunner;
  store?: SkillStore;
  agentStore?: AgentStore;
  transportStore?: TransportStore;
  /** The skill whose draft waits on every deploy. */
  draftOf?: string;
  wake?: () => Promise<void>;
}) {
  const draftStore = mock<Pick<SkillDraftStore, "getDraftAwaiting">>();
  draftStore.getDraftAwaiting.mockResolvedValue(
    opts.draftOf === undefined ? undefined : mock<SkillDraftRow>({ skillName: opts.draftOf }),
  );
  return createSkills({
    draftStore,
    relay: { wake: opts.wake ?? (async () => {}) },
    channelId: "ch-1",
    defaultUserId: USER_ID,
    runInTx: fakeRunInTx,
    transportStore: opts.transportStore ?? makeTransportStore(),
    agentStore: opts.agentStore ?? mockAgentStore(),
    skillRunner: opts.runner,
    skillStore: opts.store,
  });
}

describe("another user the channel admits", () => {
  it.each<[string, (skills: SkillsNamespace) => Promise<Result<unknown, TransportError>>]>([
    ["approve", (s) => s.approveDeploy("deploy-1", OTHER_HANDLE, CHAT, shownWhole)],
    ["deny", (s) => s.denyDeploy("deploy-1", OTHER_HANDLE)],
    ["disable by name", (s) => s.disable(OTHER_HANDLE, "echo")],
    ["disable by id", (s) => s.disableById("skill-1", OTHER_HANDLE)],
    ["roll back", (s) => s.rollbackDeploy("deploy-1", OTHER_HANDLE, CHAT)],
    ["enable", (s) => s.enable(OTHER_HANDLE, "echo", CHAT)],
  ])("can't %s: only the installation's owner decides", async (_what, decide) => {
    const runner = mock<SkillRunner>();
    const store = mock<SkillStore>();

    const result = await decide(makeSkills({ runner, store }));

    expect(result._unsafeUnwrapErr()).toEqual(OWNER_ONLY);
    expect(runner.approveDeploy).not.toHaveBeenCalled();
    expect(runner.denyDeploy).not.toHaveBeenCalled();
    expect(runner.deregister).not.toHaveBeenCalled();
    expect(runner.rollbackDeploy).not.toHaveBeenCalled();
    expect(runner.enable).not.toHaveBeenCalled();
  });

  it("still lists the skills", async () => {
    const runner = mock<SkillRunner>();
    runner.listAll.mockResolvedValue([]);
    expect((await makeSkills({ runner }).list(OTHER_HANDLE)).isOk()).toBe(true);
  });
});

describe("Transport.skills.list", () => {
  it("returns enabled + disabled rows from runner.listAll", async () => {
    const runner = mock<SkillRunner>();
    runner.listAll.mockResolvedValue([
      {
        name: "alpha",
        tier: "wasm",
        riskTier: "auto",
        disabled: false,
        gitSha: "111",
        pendingDeploy: null,
      } satisfies SkillSummary,
      {
        name: "beta",
        tier: "container",
        riskTier: "approve",
        disabled: true,
        gitSha: "222",
        pendingDeploy: null,
      } satisfies SkillSummary,
    ]);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.list(KNOWN_HANDLE);
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()).toEqual([
      {
        name: "alpha",
        tier: "wasm",
        riskTier: "auto",
        disabled: false,
        gitSha: "111",
        pendingDeploy: null,
      },
      {
        name: "beta",
        tier: "container",
        riskTier: "approve",
        disabled: true,
        gitSha: "222",
        pendingDeploy: null,
      },
    ]);
  });

  it("rejects unknown caller with identity_rejected", async () => {
    const skills = makeSkills({
      runner: mock<SkillRunner>(),
      store: mock<SkillStore>(),
    });
    const result = await skills.list(UNKNOWN_HANDLE);
    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns skills_disabled when runner is unwired", async () => {
    const skills = makeSkills({});
    const result = await skills.list(KNOWN_HANDLE);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skills_disabled" });
  });
});

describe("Transport.skills.disable", () => {
  it("maps runner.deregister=deregistered → ok({name})", async () => {
    const runner = mock<SkillRunner>();
    runner.deregister.mockResolvedValue({
      kind: "deregistered",
      name: "echo",
    } satisfies DeregisterResult);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.disable(KNOWN_HANDLE, "echo");
    expect(result._unsafeUnwrap()).toEqual({ name: "echo" });
    expect(runner.deregister).toHaveBeenCalledWith({ name: "echo" });
  });

  it("maps runner.deregister=rejected:not_found → err(skill_not_found)", async () => {
    const runner = mock<SkillRunner>();
    runner.deregister.mockResolvedValue({
      kind: "rejected",
      name: "ghost",
      reason: "not_found",
    } satisfies DeregisterResult);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.disable(KNOWN_HANDLE, "ghost");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skill_not_found", name: "ghost" });
  });

  it("rejects unknown caller before calling runner", async () => {
    const runner = mock<SkillRunner>();
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.disable(UNKNOWN_HANDLE, "echo");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(runner.deregister).not.toHaveBeenCalled();
  });

  it("rethrows infrastructure errors (DB / network) — Result wraps domain failures only", async () => {
    // The runner returns Result<T, DeregisterFailureReason> for domain
    // states (skill not found). Infrastructure errors (DB outage,
    // store throw) still escape via Promise rejection — the transport
    // contract is "domain failures are Result, infra failures are
    // 500-class throws upstream."
    const runner = mock<SkillRunner>();
    runner.deregister.mockRejectedValue(new Error("connection refused"));
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    await expect(skills.disable(KNOWN_HANDLE, "echo")).rejects.toThrow(/connection refused/);
  });
});

describe("Transport.skills.disableById", () => {
  const SKILL_ID = "019d0000-0000-7000-8000-0000000000ab";

  function storeWithSkill(skill: Pick<SkillRow, "id" | "name"> | undefined): SkillStore {
    const store = mock<SkillStore>();
    store.getSkillById.mockResolvedValue(skill ? { ...mock<SkillRow>(), ...skill } : undefined);
    return store;
  }

  it("deregisters the skill the id names → ok({name})", async () => {
    const runner = mock<SkillRunner>();
    runner.deregister.mockResolvedValue({
      kind: "deregistered",
      name: "echo",
    } satisfies DeregisterResult);
    const store = storeWithSkill({ id: SKILL_ID, name: "echo" });
    const skills = makeSkills({ runner, store });

    const result = await skills.disableById(SKILL_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrap()).toEqual({ name: "echo" });
    expect(store.getSkillById).toHaveBeenCalledWith(expect.anything(), SKILL_ID);
    expect(runner.deregister).toHaveBeenCalledWith({ name: "echo" });
  });

  it("returns skill_id_not_found when no skill has the id", async () => {
    const runner = mock<SkillRunner>();
    const skills = makeSkills({ runner, store: storeWithSkill(undefined) });

    const result = await skills.disableById(SKILL_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "skill_id_not_found", skillId: SKILL_ID });
    expect(runner.deregister).not.toHaveBeenCalled();
  });

  it("returns skill_not_found when the skill goes away before the deregister", async () => {
    const runner = mock<SkillRunner>();
    runner.deregister.mockResolvedValue({
      kind: "rejected",
      name: "echo",
      reason: "not_found",
    } satisfies DeregisterResult);
    const skills = makeSkills({ runner, store: storeWithSkill({ id: SKILL_ID, name: "echo" }) });

    const result = await skills.disableById(SKILL_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "skill_not_found", name: "echo" });
  });

  it("rejects an unknown tapper before reading the skill", async () => {
    const runner = mock<SkillRunner>();
    const store = storeWithSkill({ id: SKILL_ID, name: "echo" });
    const skills = makeSkills({ runner, store });

    const result = await skills.disableById(SKILL_ID, UNKNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(store.getSkillById).not.toHaveBeenCalled();
    expect(runner.deregister).not.toHaveBeenCalled();
  });

  it("returns skills_disabled when the runtime is unwired", async () => {
    const skills = makeSkills({});

    const result = await skills.disableById(SKILL_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "skills_disabled" });
  });
});

describe("Transport.skills.enable", () => {
  it("maps runner.enable=enabled → ok({alreadyEnabled:false}) with the schedule it now runs", async () => {
    const runner = mock<SkillRunner>();
    runner.enable.mockResolvedValue({
      kind: "enabled",
      name: "echo",
      gitSha: "abc",
      schedule: "0 9 * * *",
    } satisfies EnableResult);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.enable(KNOWN_HANDLE, "echo", CHAT);
    expect(result._unsafeUnwrap()).toEqual({
      name: "echo",
      alreadyEnabled: false,
      schedule: "0 9 * * *",
    });
  });

  it("enables as the caller, with the chat's conversation when it is theirs", async () => {
    const runner = mock<SkillRunner>();
    runner.enable.mockResolvedValue({
      kind: "enabled",
      name: "echo",
      gitSha: "abc",
      schedule: null,
    });
    const transportStore = makeTransportStore();
    vi.mocked(transportStore.resolveSession).mockResolvedValue(chatSession("conv-9"));
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(conversationOf(USER_ID, "profile-9")),
    });
    const skills = makeSkills({
      runner,
      store: mock<SkillStore>(),
      transportStore,
      agentStore,
    });

    await skills.enable(KNOWN_HANDLE, "echo", CHAT);

    expect(runner.enable).toHaveBeenCalledWith({
      name: "echo",
      origin: {
        kind: "user",
        actor: { identityId: IDENTITY_ID, userId: USER_ID },
        conversation: { userId: USER_ID, profileId: "profile-9" },
      },
    });
  });

  it("maps runner.enable=already_enabled → ok({alreadyEnabled:true})", async () => {
    const runner = mock<SkillRunner>();
    runner.enable.mockResolvedValue({
      kind: "already_enabled",
      name: "echo",
      gitSha: "abc",
    } satisfies EnableResult);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.enable(KNOWN_HANDLE, "echo", CHAT);
    expect(result._unsafeUnwrap()).toEqual({ name: "echo", alreadyEnabled: true });
  });

  it("maps runner.enable=rejected:not_found → err(skill_not_found)", async () => {
    const runner = mock<SkillRunner>();
    runner.enable.mockResolvedValue({
      kind: "rejected",
      name: "ghost",
      reason: "not_found",
    } satisfies EnableResult);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.enable(KNOWN_HANDLE, "ghost", CHAT);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skill_not_found", name: "ghost" });
  });

  it("maps runner.enable=rejected:no_live_deploy → err(skill_no_live_deploy)", async () => {
    const runner = mock<SkillRunner>();
    runner.enable.mockResolvedValue({
      kind: "rejected",
      name: "denied-skill",
      reason: "no_live_deploy",
    } satisfies EnableResult);
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.enable(KNOWN_HANDLE, "denied-skill", CHAT);
    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_no_live_deploy",
      name: "denied-skill",
    });
  });

  it("rejects unknown caller before calling runner", async () => {
    const runner = mock<SkillRunner>();
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.enable(UNKNOWN_HANDLE, "echo", CHAT);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(runner.enable).not.toHaveBeenCalled();
  });

  it("returns skills_disabled when runner is unwired", async () => {
    const skills = makeSkills({});
    const result = await skills.enable(KNOWN_HANDLE, "echo", CHAT);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skills_disabled" });
  });
});

/**
 * `approveDeploy` / `denyDeploy` are the lifecycle pair backing the
 * skills-approval inline keyboard in the Telegram adapter. Both perform a
 * pre-check against `SkillStore.getDeployById` to produce precise error
 * codes ahead of the runner call; the test matrix covers each branch in
 * isolation. The store is mocked because the contract under test is the
 * transport-layer mapping, not the SQL.
 */

const PENDING_ID = "019d0000-0000-7000-8000-000000000020";
const SKILL_ID = "019d0000-0000-7000-8000-000000000021";

function makeDeployRow(overrides: Partial<SkillDeployRow> = {}): SkillDeployRow {
  return {
    id: PENDING_ID,
    skillId: SKILL_ID,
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

describe("Transport.skills.approveDeploy", () => {
  it("happy path: pending → runner.approveDeploy → ok({pendingId, skillName, gitSha})", async () => {
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue(
      liveRegisterResult({
        riskTier: "approve",
        gitSha: "1111111111111111111111111111111111111111",
      }),
    );
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(result._unsafeUnwrap()).toEqual({
      pendingId: PENDING_ID,
      skillName: "echo",
      gitSha: "1111111111111111111111111111111111111111",
    });
    // The tapper's identity row and user: `approved_by` references
    // `user_identities`, and a schedule this approval sets runs as the user.
    // No session in the chat, so no conversation to take a profile from.
    expect(runner.approveDeploy).toHaveBeenCalledWith({
      pendingId: PENDING_ID,
      origin: {
        kind: "user",
        actor: { identityId: IDENTITY_ID, userId: USER_ID },
        conversation: null,
      },
      showsWhole: shownWhole,
    });
  });

  it("names the deploy to read instead, when its chat could not show it whole", async () => {
    const gitSha = "abcdef0abcdef0abcdef0abcdef0abcdef0abcd0";
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue({
      name: "echo",
      riskTier: "approve",
      status: "rejected",
      gitSha,
      errors: [MORE_THAN_SHOWN_AT_APPROVE],
    });
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());

    const result = await makeSkills({ runner, store }).approveDeploy(
      PENDING_ID,
      KNOWN_HANDLE,
      CHAT,
      shownWhole,
    );

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_too_long",
      deployId: PENDING_ID,
      skillName: "echo",
      gitSha,
    });
    expect(runner.approveDeploy).toHaveBeenCalledWith(
      expect.objectContaining({ pendingId: PENDING_ID, showsWhole: shownWhole }),
    );
  });

  it("passes the conversation of the chat the tap came from as the approval's origin", async () => {
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue(
      liveRegisterResult({
        riskTier: "approve",
        gitSha: "1111111111111111111111111111111111111111",
      }),
    );
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const transportStore = makeTransportStore();
    vi.mocked(transportStore.resolveSession).mockImplementation(async (_tx, _channelId, address) =>
      address === CHAT ? chatSession("conv-9") : undefined,
    );
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockImplementation(async (_tx: unknown, id: string) =>
          id === "conv-9" ? conversationOf(USER_ID, "profile-9") : undefined,
        ),
    });
    const skills = makeSkills({ runner, store, transportStore, agentStore });

    await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(runner.approveDeploy).toHaveBeenCalledWith({
      pendingId: PENDING_ID,
      origin: {
        kind: "user",
        actor: { identityId: IDENTITY_ID, userId: USER_ID },
        conversation: { userId: USER_ID, profileId: "profile-9" },
      },
      showsWhole: shownWhole,
    });
  });

  it("returns skills_disabled when runner/store are unwired", async () => {
    const skills = makeSkills({});
    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skills_disabled" });
  });

  it("rejects unknown caller before any store/runner call", async () => {
    const runner = mock<SkillRunner>();
    const store = mock<SkillStore>();
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, UNKNOWN_HANDLE, CHAT, shownWhole);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(store.getDeployById).not.toHaveBeenCalled();
    expect(runner.approveDeploy).not.toHaveBeenCalled();
  });

  it("returns skill_deploy_not_found when getDeployById returns undefined", async () => {
    const runner = mock<SkillRunner>();
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(undefined);
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_not_found",
      pendingId: PENDING_ID,
    });
    expect(runner.approveDeploy).not.toHaveBeenCalled();
  });

  it("returns skill_deploy_not_pending when status is already resolved", async () => {
    const runner = mock<SkillRunner>();
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow({ status: "live" }));
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_not_pending",
      pendingId: PENDING_ID,
      status: "live",
    });
    expect(runner.approveDeploy).not.toHaveBeenCalled();
  });

  it.each([
    [
      "deploy_not_pending: status is 'denied'",
      { code: "skill_deploy_not_pending", pendingId: PENDING_ID, status: "denied" },
    ],
    ["deploy_not_found", { code: "skill_deploy_not_found", pendingId: PENDING_ID }],
  ])("maps the runner's `%s` rejection onto its error code", async (reason, expected) => {
    // A resolution landing between the pre-read and the approve reaches the
    // runner's own guard; its reason is a string, recovered by prefix.
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue({
      name: "echo",
      riskTier: "approve",
      status: "rejected",
      gitSha: "abc",
      errors: [reason],
    });
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(result._unsafeUnwrapErr()).toEqual(expected);
  });

  it("maps runner result status=rejected → skill_deploy_register_failed with reason", async () => {
    // The runner can race past the pre-check (deploy resolved between the
    // getDeployById read and the approveDeploy call). The transport
    // forwards the first runner-reported error message verbatim so the
    // toast text is useful.
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue({
      name: "echo",
      riskTier: "approve",
      status: "rejected",
      gitSha: "abc",
      errors: ["non_fast_forward_at_approve_time", "lost the race"],
    });
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_register_failed",
      pendingId: PENDING_ID,
      reason: "non_fast_forward_at_approve_time",
    });
  });

  it("synthesises a reason when runner returned a non-live status with no errors", async () => {
    // Defence-in-depth: if a runner ever returns `status: "no_op"` or
    // `"pending_approval"` here (theoretically impossible for an approve
    // path), the transport must still produce a non-empty toast.
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue({
      name: "echo",
      riskTier: "approve",
      status: "no_op",
      gitSha: "abc",
    });
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const skills = makeSkills({ runner, store });

    const result = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    const e = result._unsafeUnwrapErr();
    expect(e.code).toBe("skill_deploy_register_failed");
    if (e.code === "skill_deploy_register_failed") {
      expect(e.reason).toMatch(/no_op/);
    }
  });
});

describe("a deploy a skill draft waits on", () => {
  it("is approved or denied with the draft's wake hurried, and Deny names the draft", async () => {
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue(liveRegisterResult({ name: "echo", gitSha: "abc" }));
    runner.denyDeploy.mockResolvedValue(ok(undefined));
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const wake = vi.fn(async () => {});
    const skills = makeSkills({ runner, store, draftOf: "echo", wake });

    expect((await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole)).isOk()).toBe(
      true,
    );
    expect(wake).toHaveBeenCalledTimes(1);
    expect((await skills.denyDeploy(PENDING_ID, KNOWN_HANDLE))._unsafeUnwrap()).toEqual({
      pendingId: PENDING_ID,
      draftName: "echo",
    });
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["echo", /Tap Deny, then Retry on the draft's card/],
    [undefined, /^non_fast_forward_at_approve_time$/],
  ])("once main has moved, points the owner of draft %s on", async (draftOf, advice) => {
    const runner = mock<SkillRunner>();
    runner.approveDeploy.mockResolvedValue({
      name: "",
      riskTier: "approve",
      status: "rejected",
      gitSha: "abc",
      errors: ["non_fast_forward_at_approve_time"],
    });
    const store = mock<SkillStore>();
    store.getDeployById.mockResolvedValue(makeDeployRow());
    const skills = makeSkills({ runner, store, ...(draftOf !== undefined && { draftOf }) });

    const refused = await skills.approveDeploy(PENDING_ID, KNOWN_HANDLE, CHAT, shownWhole);

    expect(refused._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_register_failed",
      pendingId: PENDING_ID,
      reason: expect.stringMatching(advice),
    });
  });
});

describe("Transport.skills.denyDeploy", () => {
  it("happy path: runner.denyDeploy transitions → ok({pendingId})", async () => {
    const runner = mock<SkillRunner>();
    runner.denyDeploy.mockResolvedValue(ok(undefined));
    const store = mock<SkillStore>();
    const skills = makeSkills({ runner, store });

    const result = await skills.denyDeploy(PENDING_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrap()).toEqual({ pendingId: PENDING_ID, draftName: null });
    expect(runner.denyDeploy).toHaveBeenCalledWith({ pendingId: PENDING_ID });
  });

  it("forwards optional reason when provided", async () => {
    const runner = mock<SkillRunner>();
    runner.denyDeploy.mockResolvedValue(ok(undefined));
    const store = mock<SkillStore>();
    const skills = makeSkills({ runner, store });

    await skills.denyDeploy(PENDING_ID, KNOWN_HANDLE, "looks unsafe");

    expect(runner.denyDeploy).toHaveBeenCalledWith({
      pendingId: PENDING_ID,
      reason: "looks unsafe",
    });
  });

  it("returns skills_disabled when the runner is unwired", async () => {
    const skills = makeSkills({});
    const result = await skills.denyDeploy(PENDING_ID, KNOWN_HANDLE);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skills_disabled" });
  });

  it("rejects unknown caller before any store/runner call", async () => {
    const runner = mock<SkillRunner>();
    const store = mock<SkillStore>();
    const skills = makeSkills({ runner, store });

    const result = await skills.denyDeploy(PENDING_ID, UNKNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(runner.denyDeploy).not.toHaveBeenCalled();
  });

  it("maps the runner's not_found onto skill_deploy_not_found", async () => {
    const runner = mock<SkillRunner>();
    runner.denyDeploy.mockResolvedValue(err({ kind: "not_found", pendingId: PENDING_ID }));
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.denyDeploy(PENDING_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_not_found",
      pendingId: PENDING_ID,
    });
    expect(runner.denyDeploy).toHaveBeenCalledWith({ pendingId: PENDING_ID });
  });

  it("maps the runner's not_pending onto skill_deploy_not_pending with the row's status", async () => {
    // A second tap on an already-denied keyboard toasts "already resolved",
    // not "denied".
    const runner = mock<SkillRunner>();
    runner.denyDeploy.mockResolvedValue(
      err({ kind: "not_pending", pendingId: PENDING_ID, status: "denied" }),
    );
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    const result = await skills.denyDeploy(PENDING_ID, KNOWN_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_deploy_not_pending",
      pendingId: PENDING_ID,
      status: "denied",
    });
  });
});

describe("Transport.skills.rollbackDeploy", () => {
  const RESTORED = {
    kind: "restored" as const,
    skillName: "echo",
    restoredGitSha: "1".repeat(40),
    gitSha: "3".repeat(40),
  };

  it("rolls back as the tapper with the conversation of the chat the tap came from", async () => {
    const runner = mock<SkillRunner>();
    runner.rollbackDeploy.mockResolvedValue(ok(RESTORED));
    const transportStore = makeTransportStore();
    vi.mocked(transportStore.resolveSession).mockImplementation(async (_tx, _channelId, address) =>
      address === CHAT ? chatSession("conv-9") : undefined,
    );
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockImplementation(async (_tx: unknown, id: string) =>
          id === "conv-9" ? conversationOf(USER_ID, "profile-9") : undefined,
        ),
    });
    const skills = makeSkills({ runner, store: mock<SkillStore>(), transportStore, agentStore });

    const result = await skills.rollbackDeploy(PENDING_ID, KNOWN_HANDLE, CHAT);

    expect(result._unsafeUnwrap()).toEqual(RESTORED);
    expect(runner.rollbackDeploy).toHaveBeenCalledWith({
      deployId: PENDING_ID,
      origin: {
        kind: "user",
        actor: { identityId: IDENTITY_ID, userId: USER_ID },
        conversation: { userId: USER_ID, profileId: "profile-9" },
      },
    });
  });

  it.each([
    [{ kind: "not_found" as const }, { code: "skill_deploy_not_found", pendingId: PENDING_ID }],
    [{ kind: "superseded" as const }, { code: "skill_deploy_superseded", deployId: PENDING_ID }],
    [
      { kind: "not_an_edit" as const },
      {
        code: "skill_rollback_failed",
        deployId: PENDING_ID,
        reason: "the deploy did not go live, or replaced no other live version",
      },
    ],
    [
      { kind: "refused" as const, reason: "main_moved: retry" },
      { code: "skill_rollback_failed", deployId: PENDING_ID, reason: "main_moved: retry" },
    ],
  ])("maps the runner's %o onto its transport error", async (outcome, error) => {
    const runner = mock<SkillRunner>();
    runner.rollbackDeploy.mockResolvedValue(err(outcome));
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    expect(
      (await skills.rollbackDeploy(PENDING_ID, KNOWN_HANDLE, CHAT))._unsafeUnwrapErr(),
    ).toEqual(error);
  });

  it("returns skills_disabled when the runner is unwired", async () => {
    const skills = makeSkills({ store: mock<SkillStore>() });
    expect(
      (await skills.rollbackDeploy(PENDING_ID, KNOWN_HANDLE, CHAT))._unsafeUnwrapErr(),
    ).toEqual({
      code: "skills_disabled",
    });
  });

  it("rejects an unknown tapper before calling the runner", async () => {
    const runner = mock<SkillRunner>();
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    expect(
      (await skills.rollbackDeploy(PENDING_ID, UNKNOWN_HANDLE, CHAT))._unsafeUnwrapErr(),
    ).toEqual({ code: "identity_rejected" });
    expect(runner.rollbackDeploy).not.toHaveBeenCalled();
  });
});

describe("Transport.skills.mirrorStatus", () => {
  it("returns the runner's view of the skills remote", async () => {
    const runner = mock<SkillRunner>();
    runner.mirrorStatus.mockResolvedValue({ status: "behind", lastFailure: "timeout" });
    const skills = makeSkills({ runner, store: mock<SkillStore>() });

    expect((await skills.mirrorStatus(KNOWN_HANDLE))._unsafeUnwrap()).toEqual({
      status: "behind",
      lastFailure: "timeout",
    });
  });

  it("rejects an unknown caller, and returns skills_disabled when the runner is unwired", async () => {
    const runner = mock<SkillRunner>();
    expect((await makeSkills({ runner }).mirrorStatus(UNKNOWN_HANDLE))._unsafeUnwrapErr()).toEqual({
      code: "identity_rejected",
    });
    expect(runner.mirrorStatus).not.toHaveBeenCalled();
    expect((await makeSkills({}).mirrorStatus(KNOWN_HANDLE))._unsafeUnwrapErr()).toEqual({
      code: "skills_disabled",
    });
  });
});
