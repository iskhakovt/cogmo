import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mkCtx, transportWith } from "../../../../test/telegram/command-fixtures.js";
import { handleDisable, handleEnable, handleSkills } from "./skills.js";

describe("handleSkills: drafts", () => {
  it("still lists the skills when the drafts don't read", async () => {
    const alpha = {
      name: "alpha",
      tier: "wasm",
      riskTier: "auto",
      disabled: false,
      gitSha: "1234567abcdef",
      pendingDeploy: null,
    };
    const transport = transportWith({
      skills: { list: vi.fn().mockResolvedValue(ok([alpha])) },
      skillDrafts: { list: vi.fn().mockResolvedValue(err({ code: "identity_rejected" })) },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toBe(
      "Skills:\nalpha [wasm/auto] @ 1234567\nYou're not authorized on this bot.",
    );
  });

  it("lists the caller's open drafts, also with no skill yet", async () => {
    const since = new Date("2026-05-01T08:30:10Z");
    const transport = transportWith({
      skills: { list: vi.fn().mockResolvedValue(ok([])) },
      skillDrafts: {
        list: vi.fn().mockResolvedValue(
          ok([
            { name: "echo", status: "authoring", blockedReason: null, queued: false, since },
            { name: "news", status: "authoring", blockedReason: null, queued: true, since },
            { name: "tides", status: "blocked", blockedReason: "main_moved", queued: false, since },
          ]),
        ),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toBe(
      "Drafts (/skills abandon <name> ends one):\necho — being written, since 2026-05-01 08:30 UTC\nnews — waiting for another coding task to end, since 2026-05-01 08:30 UTC\ntides — stopped (main moved), since 2026-05-01 08:30 UTC",
    );
  });

  it("abandons one by name", async () => {
    const transport = transportWith({});
    const ctx = mkCtx("abandon echo");
    await handleSkills(transport, ctx);
    expect(transport.skillDrafts.abandon).toHaveBeenCalledWith(expect.any(String), "echo");
    expect(ctx.reply).toHaveBeenCalledWith("Draft of echo abandoned.");
  });

  it.each(["abandon", "abandon two names", "drop echo"])(
    "answers `/skills %s` with its usage",
    async (match) => {
      const transport = transportWith({});
      const ctx = mkCtx(match);
      await handleSkills(transport, ctx);
      expect(transport.skillDrafts.abandon).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledWith("Usage: /skills, or /skills abandon <name>");
    },
  );

  it("says why it could not abandon one", async () => {
    const transport = transportWith({
      skillDrafts: {
        abandon: vi.fn().mockResolvedValue(err({ code: "skill_draft_none_open", name: "echo" })),
      },
    });
    const ctx = mkCtx("abandon echo");
    await handleSkills(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith('No open draft named "echo". Use /skills to list.');
  });
});

describe("handleSkills", () => {
  it("renders one line per skill, with disabled marker", async () => {
    const transport = transportWith({
      skills: {
        list: vi.fn().mockResolvedValue(
          ok([
            {
              name: "alpha",
              tier: "wasm",
              riskTier: "auto",
              disabled: false,
              gitSha: "1234567abcdef",
              pendingDeploy: null,
            },
            {
              name: "beta",
              tier: "container",
              riskTier: "approve",
              disabled: true,
              gitSha: "fedcba9012345",
              pendingDeploy: null,
            },
          ]),
        ),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    const reply = (ctx.reply.mock.calls[0]?.[0] ?? "") as string;
    expect(reply).toBe(
      "Skills:\nalpha [wasm/auto] @ 1234567\nbeta [container/approve] @ fedcba9 (disabled)",
    );
  });

  it.each([
    [
      { status: "behind", lastFailure: "unreachable" },
      "Skills remote: behind local main (last push: unreachable); it is pushed every 10 minutes.",
    ],
    [
      { status: "diverged", lastFailure: "rejected" },
      "Skills remote: diverged from local main. Check what its main holds (`git -C $COGMO_SKILLS_PATH ls-remote origin main`), then push local main over it, as an identity allowed to force-push it: `git -C $COGMO_SKILLS_PATH push --force-with-lease=main:<that sha> origin main`.",
    ],
  ])("ends with the skills remote's lag when it is %o", async (mirror, line) => {
    const transport = transportWith({
      skills: {
        list: vi.fn().mockResolvedValue(
          ok([
            {
              name: "alpha",
              tier: "wasm",
              riskTier: "auto",
              disabled: false,
              gitSha: "1234567abcdef",
              pendingDeploy: null,
            },
          ]),
        ),
        mirrorStatus: vi.fn().mockResolvedValue(ok(mirror)),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toBe(`Skills:\nalpha [wasm/auto] @ 1234567\n${line}`);
  });

  it("says nothing about a synced remote", async () => {
    const transport = transportWith({
      skills: {
        list: vi.fn().mockResolvedValue(
          ok([
            {
              name: "alpha",
              tier: "wasm",
              riskTier: "auto",
              disabled: false,
              gitSha: "1234567abcdef",
              pendingDeploy: null,
            },
          ]),
        ),
        mirrorStatus: vi.fn().mockResolvedValue(ok({ status: "synced", lastFailure: null })),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toBe("Skills:\nalpha [wasm/auto] @ 1234567");
  });

  it("shows a pending deploy's shas and full id on its skill's line", async () => {
    const id = "01960000-0000-7000-8000-000000000001";
    const transport = transportWith({
      skills: {
        list: vi.fn().mockResolvedValue(
          ok([
            {
              name: "gamma",
              tier: "wasm",
              riskTier: "approve",
              disabled: true,
              gitSha: "abc1234ffff",
              pendingDeploy: { id, gitSha: "def5678eeee", priorGitSha: "abc1234ffff" },
            },
          ]),
        ),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith(
      `Skills:\ngamma [wasm/approve] @ abc1234 (disabled) — pending approval abc1234 → def5678, id ${id}`,
    );
  });

  it("marks a pending first deploy, which replaces no live version", async () => {
    const id = "01960000-0000-7000-8000-000000000002";
    const transport = transportWith({
      skills: {
        list: vi.fn().mockResolvedValue(
          ok([
            {
              name: "delta",
              tier: "wasm",
              riskTier: "approve",
              disabled: true,
              gitSha: "def5678eeee",
              pendingDeploy: { id, gitSha: "def5678eeee", priorGitSha: null },
            },
          ]),
        ),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith(
      `Skills:\ndelta [wasm/approve] @ def5678 (disabled) — pending approval def5678 (first deploy), id ${id}`,
    );
  });

  it("splits a long inventory into several replies, each with whole lines", async () => {
    const skills = Array.from({ length: 60 }, (_, i) => ({
      name: `skill-${String(i).padStart(2, "0")}`,
      tier: "wasm" as const,
      riskTier: "approve" as const,
      disabled: true,
      gitSha: "def5678eeee",
      pendingDeploy: {
        id: `01960000-0000-7000-8000-0000000000${String(i).padStart(2, "0")}`,
        gitSha: "def5678eeee",
        priorGitSha: null,
      },
    }));
    const transport = transportWith({ skills: { list: vi.fn().mockResolvedValue(ok(skills)) } });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    const replies = ctx.reply.mock.calls.map((call) => String(call[0]));
    expect(replies.length).toBeGreaterThan(1);
    expect(replies[0]?.startsWith("Skills:\nskill-00 ")).toBe(true);
    for (const reply of replies) expect(reply.length).toBeLessThanOrEqual(4096);
    const lines = replies.join("\n").split("\n");
    expect(lines).toHaveLength(61);
    expect(lines.at(-1)?.startsWith("skill-59 ")).toBe(true);
  });

  it("nudges the user when there are no skills", async () => {
    const transport = transportWith({
      skills: { list: vi.fn().mockResolvedValue(ok([])) },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("No skills registered");
  });

  it("shows the skills remote's lag with no skills registered", async () => {
    const transport = transportWith({
      skills: {
        list: vi.fn().mockResolvedValue(ok([])),
        mirrorStatus: vi.fn().mockResolvedValue(ok({ status: "behind", lastFailure: "auth" })),
      },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledTimes(1);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain(
      "Skills remote: behind local main (last push: auth)",
    );
  });

  it("maps skills_disabled to a friendly message", async () => {
    const transport = transportWith({
      skills: { list: vi.fn().mockResolvedValue(err({ code: "skills_disabled" })) },
    });
    const ctx = mkCtx();
    await handleSkills(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("Skills runtime is unavailable");
  });
});

describe("handleDisable", () => {
  it("requires a name argument", async () => {
    const transport = transportWith();
    const ctx = mkCtx();
    await handleDisable(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith("Usage: /disable <name>");
  });

  it("calls transport.skills.disable and confirms success", async () => {
    const disable = vi.fn().mockResolvedValue(ok({ name: "echo" }));
    const transport = transportWith({ skills: { disable } });
    const ctx = mkCtx("echo");
    await handleDisable(transport, ctx);
    expect(disable).toHaveBeenCalledWith("1", "echo");
    expect(ctx.reply).toHaveBeenCalledWith('Skill "echo" disabled.');
  });

  it("renders skill_not_found with a friendly message that hints at /skills", async () => {
    const transport = transportWith({
      skills: {
        disable: vi.fn().mockResolvedValue(err({ code: "skill_not_found", name: "ghost" })),
      },
    });
    const ctx = mkCtx("ghost");
    await handleDisable(transport, ctx);
    expect(ctx.reply.mock.calls[0]?.[0]).toContain('No skill named "ghost"');
    expect(ctx.reply.mock.calls[0]?.[0]).toContain("/skills");
  });
});

describe("handleEnable", () => {
  it("requires a name argument", async () => {
    const transport = transportWith();
    const ctx = mkCtx();
    await handleEnable(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith("Usage: /enable <name>");
  });

  it("calls transport.skills.enable and confirms success", async () => {
    const enable = vi.fn().mockResolvedValue(ok({ name: "echo", alreadyEnabled: false }));
    const transport = transportWith({ skills: { enable } });
    const ctx = mkCtx("echo");
    await handleEnable(transport, ctx);
    // The chat is passed so the enabler's own conversation can supply a profile.
    expect(enable).toHaveBeenCalledWith("1", "echo", "42");
    expect(ctx.reply).toHaveBeenCalledWith('Skill "echo" enabled.');
  });

  it("says a scheduled skill now runs as the enabler", async () => {
    const enable = vi
      .fn()
      .mockResolvedValue(ok({ name: "echo", alreadyEnabled: false, schedule: "0 9 * * *" }));
    const transport = transportWith({ skills: { enable } });
    const ctx = mkCtx("echo");
    await handleEnable(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith(
      'Skill "echo" enabled. Its schedule 0 9 * * * now runs as you.',
    );
  });

  it("reports idempotent already-enabled state without re-enabling", async () => {
    const enable = vi.fn().mockResolvedValue(ok({ name: "echo", alreadyEnabled: true }));
    const transport = transportWith({ skills: { enable } });
    const ctx = mkCtx("echo");
    await handleEnable(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith('Skill "echo" is already enabled.');
  });

  it("renders skill_no_live_deploy with a re-register hint", async () => {
    const transport = transportWith({
      skills: {
        enable: vi
          .fn()
          .mockResolvedValue(err({ code: "skill_no_live_deploy", name: "denied-skill" })),
      },
    });
    const ctx = mkCtx("denied-skill");
    await handleEnable(transport, ctx);
    const reply = (ctx.reply.mock.calls[0]?.[0] ?? "") as string;
    expect(reply).toContain('"denied-skill"');
    expect(reply).toContain("no live deploy");
    expect(reply).toContain("re-register");
  });
});
