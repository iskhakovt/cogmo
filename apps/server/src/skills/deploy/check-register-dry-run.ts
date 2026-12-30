import * as R from "remeda";
import { match } from "ts-pattern";
import type { SkillManifest } from "../types.js";
import { type DeployDeps, requireRepo } from "./deploy-deps.js";
import { prepareRegister } from "./register.js";
import { cutDryRunText, type RegisterDryRun } from "./register-result.js";

/** The CPython runner's bound on what it reports (design/skills-deploy.md → Register-time CPython checks). */
const MAX_FINDINGS = 100;

/**
 * Register's steps 3 to 5 on `sha`, `prepareRegister`, without its deploy
 * (design/skills-deploy.md → Dry run): it writes nothing the deploy transaction or
 * its post-commit steps write, only what the checks' sessions and caches
 * write. `signal` is checked at the start and once the checks return, as
 * register checks it, so an abort throws its reason rather than reading as a
 * rejection it caused.
 */
export async function checkRegisterDryRun(
  deps: DeployDeps,
  opts: { sha: string; approved: SkillManifest | null; signal: AbortSignal },
): Promise<RegisterDryRun> {
  const { sha, approved, signal } = opts;
  const repo = requireRepo(deps, "checkRegister");
  signal.throwIfAborted();
  const prepared = await prepareRegister(deps, repo, { sha, approved }, signal);
  signal.throwIfAborted();
  if (prepared.isOk()) {
    return { kind: "passed", sha, riskTier: prepared.value.classifierLog.risk_tier };
  }
  return match(prepared.error)
    .returnType<RegisterDryRun>()
    .with({ kind: "refused" }, ({ errors }) => ({
      kind: "refused",
      sha,
      findings: boundFindings(errors),
    }))
    .with({ kind: "unavailable" }, ({ cause, error }) => ({
      kind: "unavailable",
      sha,
      cause,
      detail: cutDryRunText(error),
    }))
    .with({ kind: "stale_base" }, ({ mainSha }) => ({ kind: "stale_base", sha, mainSha }))
    .exhaustive();
}

/** The skills image's count of what it cut from one file's check: `<check>: <path>: and <n> more <check> findings`. */
const IMAGE_TAIL = /^(\S+): (\S+): and (\d+) more \1 findings$/;

/** What a finding past the first 100 adds to a tail: the tail's head, its check, and how many findings it stands for. */
interface LeftOut {
  head: string;
  check: string;
  count: number;
}

function leftOut(finding: string): LeftOut {
  const [, tailCheck, path, count] = finding.match(IMAGE_TAIL) ?? [];
  if (tailCheck !== undefined && path !== undefined && count !== undefined) {
    return { head: `${tailCheck}: ${path}`, check: tailCheck, count: Number(count) };
  }
  const check = finding.split(":", 1)[0] ?? "";
  return { head: check, check, count: 1 };
}

/**
 * The first 100 findings, each cut at 400 code points, then one per check
 * counting what it found past them, the check being a finding's leading
 * `<id>:` (design/coding-delegation.md → Skills-repo pre-submit → Sizes). An
 * image tail past them adds its own count to a tail that keeps its file.
 */
export function boundFindings(findings: readonly string[]): readonly string[] {
  const tails = R.groupBy(findings.slice(MAX_FINDINGS).map(leftOut), (left) => left.head);
  return [
    ...findings.slice(0, MAX_FINDINGS).map(cutDryRunText),
    ...Object.values(tails).map(
      (group) =>
        `${group[0].head}: and ${R.sumBy(group, (left) => left.count)} more ${group[0].check} findings`,
    ),
  ];
}
