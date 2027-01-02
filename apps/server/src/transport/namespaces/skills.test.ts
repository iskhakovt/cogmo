/**
 * `Transport.skills.{list, disable, enable}` — operator-facing skill
 * lifecycle surface used by `/skills`, `/disable`, `/enable` in the
 * Telegram adapter. Identity check, error mapping, and idempotency are
 * the meaningful contracts; the underlying SkillRunner is
 * mocked.
 */

import type { Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import type {
  DeregisterResult,
  EnableResult,
  SkillRunner,
  SkillSummary,
} from "../../skills/runner.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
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
/** The chat the command was sent in. */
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

function makeSkills(opts: {
  runner?: SkillRunner;
  agentStore?: AgentStore;
  transportStore?: TransportStore;
}) {
  return createSkills({
    channelId: "ch-1",
    defaultUserId: USER_ID,
    runInTx: fakeRunInTx,
    transportStore: opts.transportStore ?? makeTransportStore(),
    agentStore: opts.agentStore ?? mockAgentStore(),
    skillRunner: opts.runner,
  });
}

describe("another user the channel admits", () => {
  it.each<[string, (skills: SkillsNamespace) => Promise<Result<unknown, TransportError>>]>([
    ["disable", (s) => s.disable(OTHER_HANDLE, "echo")],
    ["enable", (s) => s.enable(OTHER_HANDLE, "echo", CHAT)],
  ])("can't %s: only the installation's owner decides", async (_what, decide) => {
    const runner = mock<SkillRunner>();

    const result = await decide(makeSkills({ runner }));

    expect(result._unsafeUnwrapErr()).toEqual(OWNER_ONLY);
    expect(runner.deregister).not.toHaveBeenCalled();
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
    const skills = makeSkills({ runner });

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
    const skills = makeSkills({ runner });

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
    const skills = makeSkills({ runner });

    const result = await skills.disable(KNOWN_HANDLE, "ghost");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "skill_not_found", name: "ghost" });
  });

  it("rejects unknown caller before calling runner", async () => {
    const runner = mock<SkillRunner>();
    const skills = makeSkills({ runner });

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
    const skills = makeSkills({ runner });

    await expect(skills.disable(KNOWN_HANDLE, "echo")).rejects.toThrow(/connection refused/);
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
    const skills = makeSkills({ runner });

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
    const skills = makeSkills({ runner });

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
    const skills = makeSkills({ runner });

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
    const skills = makeSkills({ runner });

    const result = await skills.enable(KNOWN_HANDLE, "denied-skill", CHAT);
    expect(result._unsafeUnwrapErr()).toEqual({
      code: "skill_no_live_deploy",
      name: "denied-skill",
    });
  });

  it("rejects unknown caller before calling runner", async () => {
    const runner = mock<SkillRunner>();
    const skills = makeSkills({ runner });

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

describe("Transport.skills.mirrorStatus", () => {
  it("returns the runner's view of the skills remote", async () => {
    const runner = mock<SkillRunner>();
    runner.mirrorStatus.mockResolvedValue({ status: "behind", lastFailure: "timeout" });
    const skills = makeSkills({ runner });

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
