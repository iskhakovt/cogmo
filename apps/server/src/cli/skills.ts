/**
 * `cogmo skills <command>` — list and invoke skills, and move deploys through
 * register / approve / deny / rollback / deregister as the install owner.
 */

import {
  command,
  extendType,
  positional,
  restPositionals,
  string,
  subcommands,
  type Type,
} from "cmd-ts";
import type { Result } from "neverthrow";
import { match } from "ts-pattern";
import { describeDenyDeployError } from "../skills/deploy/deny.js";
import type {
  CheckSkillsEgressError,
  SkillEgressReport,
  SkillReadError,
} from "../skills/egress/check-skills-egress.js";
import { describeEgressFinding } from "../skills/egress/egress-findings.js";
import type { RotateEgressCaError } from "../skills/egress/rotate-egress-ca.js";
import { describeInvokeRejection } from "../skills/invoke-rejection.js";
import type { SkillRunAs } from "../skills/run-as.js";
import type { RegisterResult, SkillDeployOrigin, SkillRunner } from "../skills/runner.js";
import { identifier } from "./args.js";
import type { CliIo, LoadDeps } from "./run.js";

export interface SkillsCliDeps {
  runner: SkillRunner;
  /** The install owner with the default profile — whom `run` runs as. */
  ownerRunAs(): Promise<SkillRunAs>;
  rotateEgressCa(): Promise<Result<{ generation: number }, RotateEgressCaError>>;
  /**
   * Close what the dependencies hold open, the CLI sandbox's instance row,
   * once the command ends, whether it returned or threw.
   */
  close(): Promise<void>;
}

/** What `egress-check` runs on: reads alone, so it loads without the runner and its sandbox client. */
export interface EgressCheckCliDeps {
  checkEgress(): Promise<Result<readonly SkillEgressReport[], CheckSkillsEgressError>>;
}

/** The CLI is the operator's: a schedule it puts live runs as the owner. */
const OWNER: SkillDeployOrigin = { kind: "owner" };

/** Any JSON value; the runner validates it against the skill's input schema. */
const jsonInputs: Type<string, unknown> = extendType(string, {
  displayName: "jsonInputs",
  async from(value): Promise<unknown> {
    try {
      return JSON.parse(value);
    } catch (e) {
      throw new Error(`invalid JSON inputs: ${e instanceof Error ? e.message : String(e)}`);
    }
  },
});

function skillName(description: string) {
  return positional({ type: identifier("name"), displayName: "name", description });
}

function pendingId() {
  return positional({
    type: identifier("pendingId"),
    displayName: "pendingId",
    description: "A pending-approval deploy's id.",
  });
}

export function skillsCli(
  io: CliIo,
  loadDeps: LoadDeps<SkillsCliDeps>,
  loadEgressCheckDeps: LoadDeps<EgressCheckCliDeps>,
) {
  return subcommands({
    name: "skills",
    description: "Manage and invoke skills.",
    cmds: {
      list: command({
        name: "list",
        description:
          "List every skill, disabled ones included (name, tier, risk, disabled, git_sha, pending_deploy, pending_git_sha).",
        args: {},
        handler: () => withDeps(loadDeps, (deps) => listSkills(deps, io)),
      }),
      run: command({
        name: "run",
        description: "Invoke a skill as the install owner with the default profile.",
        args: {
          name: skillName("The skill."),
          inputs: positional({
            type: jsonInputs,
            displayName: "jsonInputs",
            description: "Its inputs as one JSON argument.",
          }),
        },
        examples: [{ description: "Invoke echo", command: `cogmo skills run echo '{"x":1}'` }],
        handler: (args) => withDeps(loadDeps, (deps) => runSkill(args, deps, io)),
      }),
      register: command({
        name: "register",
        description: "Classify a feature branch in the skills repo and merge it.",
        args: {
          branch: positional({
            type: identifier("branch"),
            displayName: "branch",
            description: "The feature branch.",
          }),
        },
        handler: ({ branch }) =>
          withDeps(loadDeps, async ({ runner }) =>
            printDeploy(await runner.register({ branch, origin: OWNER }), io),
          ),
      }),
      approve: command({
        name: "approve",
        description: "Approve a pending-approval deploy.",
        args: { pendingId: pendingId() },
        handler: ({ pendingId }) =>
          withDeps(loadDeps, async ({ runner }) =>
            printDeploy(await runner.approveDeploy({ pendingId, origin: OWNER }), io),
          ),
      }),
      deny: command({
        name: "deny",
        description: "Deny a pending-approval deploy.",
        args: {
          pendingId: pendingId(),
          reason: restPositionals({
            type: string,
            displayName: "reason",
            description: "Why, as the remaining words.",
          }),
        },
        handler: (args) => withDeps(loadDeps, (deps) => denyDeploy(args, deps, io)),
      }),
      rollback: command({
        name: "rollback",
        description: "Restore a skill's files from a prior commit, in a new commit on main.",
        args: {
          name: skillName("The skill."),
          toGitSha: positional({
            type: identifier("toGitSha"),
            displayName: "toGitSha",
            description: "The commit whose version of the skill to restore.",
          }),
        },
        handler: ({ name, toGitSha }) =>
          withDeps(loadDeps, async ({ runner }) =>
            printDeploy(await runner.rollback({ name, toGitSha, origin: OWNER }), io),
          ),
      }),
      deregister: command({
        name: "deregister",
        description: "Soft-disable a skill, keeping its audit history.",
        args: { name: skillName("The skill.") },
        handler: (args) => withDeps(loadDeps, (deps) => deregisterSkill(args, deps, io)),
      }),
      "egress-check": command({
        name: "egress-check",
        description:
          "Report what the enabled container-tier skills would lose with the egress proxy as their only way out, as it is where COGMO_SKILLS_EGRESS_DIR is set. Reads their deployed code and changes nothing.",
        args: {},
        handler: async () => checkEgress(await loadEgressCheckDeps(), io),
      }),
      "rotate-egress-ca": command({
        name: "rotate-egress-ca",
        description: "Mint a new CA for the skills egress proxy, used once `cogmo serve` restarts.",
        args: {},
        handler: () => withDeps(loadDeps, (deps) => rotateEgressCa(deps, io)),
      }),
    },
  });
}

/** Run `use` with the command's dependencies, closing what they hold open however it ends. */
async function withDeps(
  loadDeps: LoadDeps<SkillsCliDeps>,
  use: (deps: SkillsCliDeps) => Promise<number>,
): Promise<number> {
  const deps = await loadDeps();
  try {
    return await use(deps);
  } finally {
    await deps.close();
  }
}

/**
 * Every skill, so a pending first deploy — whose skill row is disabled until
 * it is approved — shows with the id `cogmo skills approve` takes.
 */
async function listSkills(deps: SkillsCliDeps, io: CliIo): Promise<number> {
  const skills = await deps.runner.listAll();
  if (skills.length === 0) {
    io.out("(no skills)");
    return 0;
  }
  io.out("name\ttier\trisk\tdisabled\tgit_sha\tpending_deploy\tpending_git_sha");
  for (const s of skills) {
    io.out(
      [
        s.name,
        s.tier,
        s.riskTier,
        s.disabled ? "yes" : "no",
        s.gitSha,
        s.pendingDeploy?.id ?? "-",
        s.pendingDeploy?.gitSha ?? "-",
      ].join("\t"),
    );
  }
  return 0;
}

async function runSkill(
  args: { name: string; inputs: unknown },
  deps: SkillsCliDeps,
  io: CliIo,
): Promise<number> {
  const { name, inputs } = args;
  try {
    const runAs = await deps.ownerRunAs();
    const invoked = await deps.runner.invoke({ name, inputs, trigger: "manual", runAs });
    if (invoked.isErr()) {
      io.err(`invoke failed: ${describeInvokeRejection(invoked.error)}`);
      return 1;
    }
    const result = invoked.value;
    io.out(JSON.stringify(result, null, 2));
    return result.status === "success" ? 0 : 1;
  } catch (e) {
    io.err(`invoke failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function printDeploy(result: RegisterResult, io: CliIo): number {
  io.out(JSON.stringify(result, null, 2));
  return result.status === "rejected" ? 1 : 0;
}

async function denyDeploy(
  args: { pendingId: string; reason: string[] },
  deps: SkillsCliDeps,
  io: CliIo,
): Promise<number> {
  const { pendingId } = args;
  const reason = args.reason.length > 0 ? args.reason.join(" ") : undefined;
  const denied = await deps.runner.denyDeploy({
    pendingId,
    ...(reason !== undefined && { reason }),
  });
  if (denied.isErr()) {
    io.err(`deny failed: ${describeDenyDeployError(denied.error)}`);
    return 1;
  }
  io.out(JSON.stringify({ pendingId, status: "denied", reason: reason ?? null }, null, 2));
  return 0;
}

async function deregisterSkill(
  args: { name: string },
  deps: SkillsCliDeps,
  io: CliIo,
): Promise<number> {
  const result = await deps.runner.deregister({ name: args.name });
  if (result.kind === "rejected") {
    io.err(`deregister failed: skill not found: ${result.name}`);
    return 1;
  }
  io.out(JSON.stringify({ name: result.name, status: "disabled" }, null, 2));
  return 0;
}

async function rotateEgressCa(deps: SkillsCliDeps, io: CliIo): Promise<number> {
  return (await deps.rotateEgressCa()).match(
    ({ generation }) => {
      io.out(`egress CA generation ${generation} minted; restart \`cogmo serve\` to use it`);
      return 0;
    },
    (error) => {
      const why = match(error)
        .with(
          { kind: "no_ca" },
          () => "there is no CA yet; the proxy mints the first one when it starts",
        )
        .with(
          { kind: "rotation_pending" },
          () => "the last rotation is not in use yet; restart `cogmo serve` first",
        )
        .exhaustive();
      io.err(`rotate-egress-ca failed: ${why}`);
      return 1;
    },
  );
}

/**
 * Findings exit 0, since the check did its job; 1 is for a skill, or a whole
 * library, it could not read.
 */
async function checkEgress(deps: EgressCheckCliDeps, io: CliIo): Promise<number> {
  const checked = await deps.checkEgress();
  if (checked.isErr()) {
    const why = match(checked.error)
      .with({ kind: "repo_not_found" }, ({ path }) => `no skills repo at ${path}`)
      .with(
        { kind: "layout_not_recorded" },
        () => "the skills repo is not set up; start `cogmo serve` once",
      )
      .exhaustive();
    io.err(`egress-check failed: ${why}`);
    return 1;
  }
  const reports = checked.value;
  let affected = 0;
  let unread = 0;
  for (const { name, findings } of reports) {
    if (findings.isErr()) {
      unread += 1;
      io.err(`${name}: not checked: ${describeReadError(findings.error)}`);
    } else if (findings.value.length > 0) {
      affected += 1;
      io.out(name);
      for (const finding of findings.value) io.out(`  ${describeEgressFinding(finding)}`);
    }
  }
  io.out(
    `container-tier skills: ${reports.length - unread} checked, ${affected} with findings, ${unread} unreadable`,
  );
  io.out(
    "Where COGMO_SKILLS_EGRESS_DIR is set, the egress proxy is the only way out of container-tier skills, and what is listed does not work; elsewhere they reach the network directly.",
  );
  io.out(
    "The code is read, not run: hosts built at run time and what a dependency does are not seen.",
  );
  return unread === 0 ? 0 : 1;
}

function describeReadError(error: SkillReadError): string {
  return match(error)
    .with({ kind: "commit_not_found" }, () => "its deployed commit is not in the skills repo")
    .with({ kind: "missing_file" }, ({ file }) => `its deployed commit has no ${file}`)
    .with({ kind: "read_failed" }, ({ detail }) => detail.trim().replace(/\s+/g, " "))
    .with({ kind: "invalid_manifest" }, ({ issues }) => `invalid SKILL.md: ${issues.join("; ")}`)
    .exhaustive();
}
