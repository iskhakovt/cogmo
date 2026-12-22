import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { CpythonChecks } from "../cpython-checks.js";
import type { LockfileSnapshot } from "../deps.js";
import type { CheckFinding } from "../protocol.js";
import { skillDir } from "../skill-files.js";
import type { SkillFinding } from "../skill-gates.js";
import { SKILL_BODY_FILE, type SKILL_TEST_FILE } from "../skill-source.js";
import type { ClassifierLog, SkillManifest } from "../types.js";
import type { RegisterProxyEnv } from "./with-register-egress.js";

const log = logger.child({ component: "skills.register" });

/** The skill register's CPython checks read. */
interface CheckedSkill {
  name: string;
  /** The tip, which the log names in place of the skill. */
  gitSha: string;
  manifest: SkillManifest;
  body: string;
  testBody: string | null;
  lockfile: LockfileSnapshot | null;
}

/** Why register's CPython checks refuse a tip (design/skills.md → Register-time CPython checks → Outcomes). */
export type RegisterCpythonRejection =
  /** The checks' findings, terminal for the tip. */
  | { kind: "lint_failed"; findings: readonly SkillFinding[] }
  /** uv refused the lockfile's content, terminal for the tip. */
  | { kind: "lockfile_invalid"; detail: string }
  /** A check could not run: pausing, since nothing is wrong with the tip. */
  | { kind: "registrar_unavailable"; cause: "sandbox"; detail: string };

/** What register's CPython checks record on the deploy's classifier log, and whether the image runs tests. */
interface CpythonChecked {
  record: Pick<ClassifierLog, "toolchain_version" | "suppressions">;
  testRunner: boolean;
}

/**
 * Register's CPython checks over `skill.py` and any `test_skill.py`, after its
 * lockfile compile and before its schema import, each finding at the file it
 * names. Resolves to what the classifier log records of them: the release
 * version of the toolchain that ran them and the suppressions they accepted in
 * `skill.py`, or a null version and none where none ran: with no sandbox
 * backend configured, register skips them, logged at warn. A version other
 * than the server's `releaseVersion` is logged at warn; a check that cannot
 * run at error, without its detail, which the rejection carries.
 */
export async function checkRegisterCpython(
  checks: CpythonChecks | undefined,
  skill: CheckedSkill,
  opts: { releaseVersion: string; proxyEnv?: RegisterProxyEnv; signal: AbortSignal | undefined },
): Promise<Result<CpythonChecked, RegisterCpythonRejection>> {
  if (checks === undefined) {
    log.warn(
      { gitSha: skill.gitSha },
      "no sandbox backend is configured: register skips the lockfile compile and the CPython checks",
    );
    return ok({ record: { toolchain_version: null, suppressions: [] }, testRunner: false });
  }
  const checked = await checks.check({
    body: skill.body,
    testBody: skill.testBody,
    dependencies: skill.manifest.dependencies,
    lockfile: skill.lockfile,
    proxyEnv: opts.proxyEnv,
    signal: opts.signal,
  });
  if (checked.isErr()) {
    return err(
      match(checked.error)
        .returnType<RegisterCpythonRejection>()
        .with({ kind: "lockfile_invalid" }, ({ detail }) => ({ kind: "lockfile_invalid", detail }))
        .with({ kind: "unavailable" }, ({ detail }) => {
          log.error(
            { gitSha: skill.gitSha },
            "the CPython checks could not run; the register pauses",
          );
          return { kind: "registrar_unavailable", cause: "sandbox", detail };
        })
        .exhaustive(),
    );
  }
  const { findings, suppressions, toolchainVersion, testRunner } = checked.value;
  if (toolchainVersion !== opts.releaseVersion) {
    log.warn(
      { gitSha: skill.gitSha, toolchainVersion, releaseVersion: opts.releaseVersion },
      "the skills image's toolchain belongs to another release than the server's",
    );
  }
  if (findings.length > 0) {
    return err({
      kind: "lint_failed",
      findings: findings.map(({ file, ...finding }) => ({
        ...finding,
        path: `${skillDir(skill.name)}${findingFile(file)}`,
      })),
    });
  }
  return ok({
    record: { toolchain_version: toolchainVersion, suppressions: [...suppressions] },
    testRunner,
  });
}

/**
 * The skill file a finding names: `skill.py` where an image older than the
 * test file's checks names none. `protocol.ts` spells the names as literals,
 * so the return type ties them to `skill-source.ts`'s: a rename on either side
 * fails typecheck here.
 */
function findingFile(file: CheckFinding["file"]): typeof SKILL_BODY_FILE | typeof SKILL_TEST_FILE {
  return file ?? SKILL_BODY_FILE;
}
