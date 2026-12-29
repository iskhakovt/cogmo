import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Service } from "../../agent/service.js";
import { toolCallContext } from "../../test/factories.js";
import type { DraftSkillRefusal, SkillsService } from "../skills-service.js";
import { SKILL_EFFECTS } from "../types.js";
import { draftSkillTool } from "./draft-skill-tool.js";

/** A call as the model makes it, using everything the tool's shape offers. */
const CALL = {
  manifest: {
    name: "tide-times",
    description: "Reads the tide table of a port.",
    tier: "container",
    schedule: "0 8 * * *",
    effects: ["reads_user_data"],
    network: { allow: ["api.example.com"] },
    secrets: [
      { name: "raw_key" },
      {
        name: "header_key",
        binding: {
          destination: "https://api.example.com/v1/*",
          location: "header",
          header: "Authorization: Bearer {{value}}",
        },
      },
      {
        name: "query_key",
        binding: { destination: "https://api.example.com/v1/*", location: "query", query: "key" },
      },
      {
        name: "path_key",
        binding: {
          destination: "https://api.example.com",
          location: "path",
          path: "/bot{{value}}/*",
        },
      },
    ],
    dependencies: ["pydantic==2.0.0"],
    resources: { memory_mb: 256, wall_clock_s: 30 },
  },
  behaviour: "Fetch the table and return today's high water.",
  inputs: [{ name: "port", type: "text", description: "The port's name", required: false }],
  outputs: [{ name: "high_water", type: "time", description: "Next high water", required: true }],
  examples: [{ input: { port: "Dover" }, expected: "The next high water at Dover." }],
};

const draft = vi.fn<SkillsService["draft"]>();

function call(input: Record<string, unknown>, skills: SkillsService | undefined = service()) {
  return draftSkillTool.handler(
    input,
    {
      memory: mock<Service["memory"]>(),
      files: mock<Service["files"]>(),
      coreMemory: mock<Service["coreMemory"]>(),
      ...(skills !== undefined && { skills }),
    },
    { ...toolCallContext("k"), turnId: "t1" },
  );
}

function service(): SkillsService {
  return { register: vi.fn(), draft };
}

describe("draftSkillTool", () => {
  it("asks for the skill it was given, under the call's key", async () => {
    draft.mockResolvedValue(ok({ kind: "opened", draftId: "d1" }));

    const said = (await call(CALL))._unsafeUnwrap();

    expect(said).toMatch(/about to receive a card here with the plan for 'tide-times'/);
    expect(draft).toHaveBeenCalledExactlyOnceWith({
      spec: expect.objectContaining({
        ...CALL,
        // What the shape doesn't offer takes the manifest's defaults.
        manifest: { ...CALL.manifest, triggers: ["manual"], cost_per_call_usd: 0 },
      }),
      turnId: "t1",
      idempotencyKey: "draft_skill:k",
    });
  });

  it("promises no card here for a revision or a repeated call", async () => {
    draft.mockResolvedValue(ok({ kind: "revised", draftId: "d1" }));
    expect((await call(CALL))._unsafeUnwrap()).toMatch(/new card .* first asked for in/);
    draft.mockResolvedValue(ok({ kind: "recovered", draftId: "d1" }));
    const repeated = (await call(CALL))._unsafeUnwrap();
    expect(repeated).toMatch(/already recorded/);
    expect(repeated).not.toMatch(/card/);
  });

  it("offers every effect a manifest can declare", () => {
    expect(JSON.stringify(draftSkillTool.inputSchema)).toContain(JSON.stringify(SKILL_EFFECTS));
  });

  it("returns what is wrong with the spec, and asks for nothing", async () => {
    const pinned = { ...CALL, manifest: { ...CALL.manifest, dependencies: ["pydantic"] } };
    expect((await call(pinned))._unsafeUnwrapErr().message).toMatch(/name==version/);

    const widened = { ...CALL, manifest: { ...CALL.manifest, inputs: { type: "object" } } };
    expect((await call(widened))._unsafeUnwrapErr().message).toMatch(/inputs/);
    expect(draft).not.toHaveBeenCalled();
  });

  it.each<[DraftSkillRefusal, RegExp]>([
    [{ kind: "not_owner" }, /Only the owner/],
    [{ kind: "channel_identity_shared" }, /only a private Telegram chat/],
    [{ kind: "private_profile" }, /This profile is private/],
    [{ kind: "name_reserved" }, /Pick another/],
    [{ kind: "schedule_invalid", reason: { kind: "no_next_occurrence" } }, /no future occurrence/],
    [{ kind: "permissions_too_long", length: 3_000, max: 2_500 }, /3000 characters.* 2500/],
    [{ kind: "sandbox_unconfigured" }, /no sandbox/],
    [{ kind: "skills_repo_unconfigured" }, /skills repo/],
    [{ kind: "skill_exists" }, /delegate_coding/],
    [{ kind: "pending_deploy" }, /approve or deny it first/],
    [{ kind: "draft_open", status: "awaiting_approval" }, /they deny it first/],
    [{ kind: "draft_open", status: "authoring" }, /\/skills abandon tide-times/],
    [{ kind: "task_unsettled" }, /Retry or Abandon/],
  ])("tells the agent why it was refused: %j", async (refusal, says) => {
    draft.mockResolvedValue(err(refusal));
    expect((await call(CALL))._unsafeUnwrapErr().message).toMatch(says);
  });

  it("asks for nothing once the call is cancelled, or outside a turn", async () => {
    const services = {
      memory: mock<Service["memory"]>(),
      files: mock<Service["files"]>(),
      coreMemory: mock<Service["coreMemory"]>(),
      skills: service(),
    };
    const cancelled = { ...toolCallContext("k"), signal: AbortSignal.abort() };
    await expect(draftSkillTool.handler(CALL, services, cancelled)).rejects.toThrow(/abort/i);
    const outside = await draftSkillTool.handler(CALL, services);
    expect(outside._unsafeUnwrapErr().message).toMatch(/only within a turn/);
    expect(draft).not.toHaveBeenCalled();
  });

  it("says when the deployment has no skills", async () => {
    const rejected = await draftSkillTool.handler(CALL, {
      memory: mock<Service["memory"]>(),
      files: mock<Service["files"]>(),
      coreMemory: mock<Service["coreMemory"]>(),
    });
    expect(rejected._unsafeUnwrapErr().message).toMatch(/unavailable/);
  });
});
