import { match } from "ts-pattern";
import type { FireRefusal } from "./claim-fire.js";
import { describeWasmPackagesError, type WasmPackagesError } from "./worker-wasm/wasm.js";

/**
 * Why `invoke` declined to run a skill. Nothing executed. Only `inflight`
 * names a run row: the one a prior attempt under the same idempotency key
 * left at `recovery_point` `started` or `dispatched`. The runner can't tell a crashed
 * attempt from one still executing, and re-executing either risks firing
 * the skill's side effects twice, so it declines and names the row for an
 * operator to inspect (design/skills-runs.md → At-most-once invocation).
 */
export type SkillInvokeRejection =
  | { kind: "not_found"; name: string }
  | { kind: "disabled"; name: string }
  | { kind: "invalid_inputs"; name: string; issues: readonly string[] }
  /**
   * A `tier: container` skill in a process that runs none: a `cogmo serve`
   * with no sandbox configured, or any CLI command.
   */
  | { kind: "sandbox_unavailable"; name: string }
  /** A `tier: wasm` skill whose lockfile's packages the host could not make available. */
  | { kind: "wasm_packages_unavailable"; name: string; error: WasmPackagesError }
  /** A cron fire whose claim refused the run. */
  | { kind: "fire_refused"; name: string; refusal: FireRefusal }
  | { kind: "inflight"; name: string; runId: string };

/** One line naming the rejection, for logs and operator-facing output. */
export function describeInvokeRejection(rejection: SkillInvokeRejection): string {
  return match(rejection)
    .with({ kind: "not_found" }, ({ name }) => `skill not found: ${name}`)
    .with({ kind: "disabled" }, ({ name }) => `skill is disabled: ${name}`)
    .with(
      { kind: "invalid_inputs" },
      ({ name, issues }) =>
        `inputs failed schema validation for skill '${name}': ${issues.join("; ")}`,
    )
    .with(
      { kind: "sandbox_unavailable" },
      ({ name }) =>
        `skill '${name}' is tier=container, which runs only in \`cogmo serve\` with SANDBOX_RUNTIME set`,
    )
    .with(
      { kind: "wasm_packages_unavailable" },
      ({ name, error }) =>
        `skill '${name}' cannot run: its wasm packages are unavailable (${describeWasmPackagesError(error)})`,
    )
    .with({ kind: "fire_refused" }, ({ name, refusal }) =>
      match(refusal)
        .with(
          { kind: "skipped" },
          ({ reason }) => `skill '${name}': its fire is skipped: ${reason}`,
        )
        .with({ kind: "fire_gone" }, () => `skill '${name}': its fire's row is gone`)
        .with(
          { kind: "skill_changed" },
          () => `skill '${name}' changed since its fire was prepared`,
        )
        .exhaustive(),
    )
    .with(
      { kind: "inflight" },
      ({ name, runId }) =>
        `skill '${name}' has an in-flight run (id=${runId}) — prior attempt may have crashed mid-execute or another worker is currently executing`,
    )
    .exhaustive();
}
