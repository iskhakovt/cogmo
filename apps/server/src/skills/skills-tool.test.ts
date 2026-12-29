import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Service } from "../agent/service.js";
import { toolCallContext } from "../test/factories.js";
import {
  FIXTURE_DEPLOY_ID,
  gateGuidanceSignature,
  liveRegisterResult,
  pendingRegisterResult,
} from "../test/skills-fixtures.js";
import { ENTRYPOINT_RULE } from "./ast-rules.js";
import { NOTHING_TO_REPORT } from "./skill-result.js";
import type { SkillsService } from "./skills-service.js";
import { registerSkillTool, SKILLS_PROMPT_GUIDANCE } from "./skills-tool.js";

function makeService(skills: Pick<SkillsService, "register"> | undefined): Service {
  // mock<Service>() returns a Proxy that auto-mocks every property including
  // the optional `skills` namespace. The "missing runtime" path needs
  // `skills` to genuinely be absent, so construct a plain object with only
  // the surfaces the tool reads, adding `skills` when supplied.
  return {
    memory: mock<Service["memory"]>(),
    files: mock<Service["files"]>(),
    coreMemory: mock<Service["coreMemory"]>(),
    ...(skills !== undefined && { skills: { ...skills, draft: vi.fn() } }),
  };
}

const RegisterAckSchema = z
  .object({
    name: z.string().optional(),
    status: z.string(),
    gitSha: z.string().optional(),
    deployId: z.string().optional(),
    nextStep: z.string().optional(),
    errors: z.array(z.string()).optional(),
  })
  .passthrough();

describe("registerSkillTool", () => {
  it("calls service.skills.register and reports a live deploy", async () => {
    const register = vi.fn().mockResolvedValue(liveRegisterResult({ gitSha: "abcdef0" }));
    const skills = {
      register,
    };
    const result = (
      await registerSkillTool.handler({ branch: "skill/echo" }, makeService(skills))
    )._unsafeUnwrap();
    expect(register).toHaveBeenCalledWith({ branch: "skill/echo" });
    const parsed = RegisterAckSchema.parse(JSON.parse(result));
    expect(parsed.status).toBe("live");
    expect(parsed.name).toBe("echo");
    expect(parsed.gitSha).toBe("abcdef0");
    expect(parsed.deployId).toBe(FIXTURE_DEPLOY_ID);
    expect(parsed.nextStep).toMatch(/appears as its own tool starting next turn/);
  });

  it("passes the call's signal to the register", async () => {
    const register = vi.fn().mockResolvedValue(liveRegisterResult());
    const ctx = toolCallContext("k");

    await registerSkillTool.handler({ branch: "skill/echo" }, makeService({ register }), ctx);

    expect(register).toHaveBeenCalledWith({ branch: "skill/echo", signal: ctx.signal });
  });

  it("reports a pending deploy with its deploy id", async () => {
    const skills = {
      register: vi.fn().mockResolvedValue(pendingRegisterResult()),
    };
    const result = (
      await registerSkillTool.handler({ branch: "skill/notifier" }, makeService(skills))
    )._unsafeUnwrap();
    const parsed = RegisterAckSchema.parse(JSON.parse(result));
    expect(parsed.status).toBe("pending_approval");
    expect(parsed.deployId).toBe(FIXTURE_DEPLOY_ID);
    expect(parsed.nextStep).toMatch(/awaiting user approval/);
  });

  it("reports a no-op without a deploy id", async () => {
    const skills = {
      register: vi
        .fn()
        .mockResolvedValue({ name: "echo", riskTier: "notify", status: "no_op", gitSha: "a" }),
    };
    const result = (
      await registerSkillTool.handler({ branch: "skill/echo" }, makeService(skills))
    )._unsafeUnwrap();
    const parsed = RegisterAckSchema.parse(JSON.parse(result));
    expect(parsed.status).toBe("no_op");
    expect(parsed.deployId).toBeUndefined();
  });

  it("rejects with the error list verbatim on rejected", async () => {
    const skills = {
      register: vi.fn().mockResolvedValue({
        name: "",
        riskTier: "notify",
        status: "rejected",
        gitSha: "",
        errors: ["non_fast_forward: rebase branch onto main and retry"],
      }),
    };
    const rejection = (
      await registerSkillTool.handler({ branch: "x" }, makeService(skills))
    )._unsafeUnwrapErr();
    expect(rejection.message).toBe(
      "Register rejected: non_fast_forward: rebase branch onto main and retry. " +
        "Surface the errors verbatim and ask the user for guidance.",
    );
  });

  it("joins multiple errors and names a missing reason on rejected", async () => {
    const register = vi
      .fn()
      .mockResolvedValueOnce({
        name: "",
        riskTier: "notify",
        status: "rejected",
        gitSha: "",
        errors: ["a", "b"],
      })
      .mockResolvedValueOnce({
        name: "",
        riskTier: "notify",
        status: "rejected",
        gitSha: "",
        errors: [],
      });
    const service = makeService({ register });
    const joined = (await registerSkillTool.handler({ branch: "x" }, service))._unsafeUnwrapErr();
    expect(joined.message).toMatch(/^Register rejected: a; b\. /);
    const bare = (await registerSkillTool.handler({ branch: "x" }, service))._unsafeUnwrapErr();
    expect(bare.message).toMatch(/^Register rejected: no reason given\. /);
  });

  it("rejects with a clear message when service.skills is missing", async () => {
    const rejection = (
      await registerSkillTool.handler({ branch: "x" }, makeService(undefined))
    )._unsafeUnwrapErr();
    expect(rejection.message).toMatch(/Skills runtime is unavailable/);
  });
});

describe("SKILLS_PROMPT_GUIDANCE", () => {
  it("describes both tiers and the message the user gets", () => {
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/classifier tiers every deploy/);
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/nothing deploys silently/);
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/`notify` skill goes live at once/);
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/Disable button/);
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/waits until the user taps Approve/);
    expect(SKILLS_PROMPT_GUIDANCE).not.toMatch(/stub|one-line notification/);
  });

  it("says a scheduled run's result is sent, and when nothing is", () => {
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/sends the user what each scheduled run returns/);
    expect(SKILLS_PROMPT_GUIDANCE).toContain(NOTHING_TO_REPORT);
  });

  it("sends a new skill to draft_skill, and a change to delegate_coding", () => {
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/A new skill: `draft_skill`/);
    // A profile's tool set may leave draft_skill out; the guidance is every profile's.
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/only if you don't have `draft_skill`/);
    expect(SKILLS_PROMPT_GUIDANCE).toMatch(/Changing a skill .*\n\n1\. Use `delegate_coding`/);
  });

  it("states the Entrypoint gate's rule, with a signature the gates accept", async () => {
    expect(SKILLS_PROMPT_GUIDANCE).toContain(ENTRYPOINT_RULE);
    expect(await gateGuidanceSignature(SKILLS_PROMPT_GUIDANCE)).toEqual([]);
  });
});
