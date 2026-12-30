import type { Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { SkillsCapabilities } from "../capabilities.js";
import type { CpythonChecks } from "../cpython-checks.js";
import type { LockfileCompiler, LockfileSnapshot } from "../deps.js";
import type { RegisterEgressDeps } from "../egress/register-egress-down.js";
import type { ImportedSchemas, SchemaImportError } from "../schema-import.js";
import type { SkillsRepo } from "../skill-files.js";
import type { SkillTests } from "../skill-tests.js";
import type { SkillSourceCache } from "../source-cache.js";
import type { SkillDraftStore } from "../store/drafts.js";
import type { SkillRunIdentity, SkillStore } from "../store/index.js";
import type { SkillManifest } from "../types.js";
import type { FillBuiltins, SkillSchemaImportError, WasmProbe } from "../worker-wasm/wasm.js";
import type { RegisterGrant } from "./with-register-egress.js";

/** How the deploy use cases see skill drafts (design/skill-drafts.md). */
export interface DeployDrafts {
  store: SkillDraftStore;
  owedEvents: Pick<OwedEventStore, "record">;
}

/** What the deploy use cases (register, approve, rollback, enable) share. */
export interface DeployDeps {
  store: SkillStore;
  runInTx: Transactor;
  /** The skill drafts a deploy is checked against, and moves. */
  drafts: DeployDrafts;
  /** Resolves the GitHub identity the mirror push authenticates with. */
  secretsStore: SecretsStore;
  /** The install owner with the default profile — what an `owner` origin runs as. */
  defaultRunAs: SkillRunIdentity;
  /** The bare skills repo; unset on runners built for invoke-only tests. */
  skillsRepo: SkillsRepo | undefined;
  sourceCache: SkillSourceCache;
  /** Re-resolves a manifest's dependencies; unset degrades to presence + hash checks. */
  lockfileCompiler: LockfileCompiler | undefined;
  /**
   * The first occurrence of `schedule` after now, in the user's timezone, or
   * null when there is none — the all-or-none pair `(schedule, nextRunAt)`.
   */
  scheduleNextRunAt(schedule: string | null): Date | null;
  /** What this deployment enforces now; the classifier reads it for the tier. */
  readCapabilities(): Promise<SkillsCapabilities>;
  /**
   * The egress proxy the deploys' sessions go through, or undefined where the
   * deployment has none or no sandbox (design/skills-egress.md → Egress proxy).
   */
  egress: RegisterEgressDeps | undefined;
  /**
   * Register's CPython checks, or undefined when no sandbox backend is
   * configured: register then skips them (design/skills-deploy.md → Register-time
   * CPython checks).
   */
  cpythonChecks: CpythonChecks | undefined;
  /**
   * The server's release version (`ReleaseToolchain.version`), which register
   * compares the checks' toolchain version against.
   */
  releaseVersion: string;
  /**
   * Register's run of a skill's tests, or undefined when no sandbox backend
   * is configured: register then records `not_run: no_sandbox`
   * (design/skills-deploy.md → Register-time tests).
   */
  skillTests: SkillTests | undefined;
  /**
   * The container tier's schema import at register, or undefined when no
   * register sandbox is configured: every container skill then takes the
   * legacy schema path, its frontmatter. Without the shared venv
   * volume (`installsDependencies` false), so does one with dependencies
   * (design/skills.md → Contracts).
   */
  containerSchemas:
    | {
        installsDependencies: boolean;
        importSchemas(
          source: {
            body: string;
            lockfile: LockfileSnapshot | null;
            resources: SkillManifest["resources"];
            grant: RegisterGrant;
          },
          signal?: AbortSignal,
        ): Promise<Result<ImportedSchemas, SchemaImportError>>;
      }
    | undefined;
  /**
   * The wasm tier's host side at register: the probe that load-tests native
   * built-ins under the boundary's flags, the fill of the cache it loads
   * from, and the schema import, which fetches and publishes the skill's
   * packages, so the first run pays no download, and reads its models' JSON
   * Schemas in a child.
   */
  wasm: {
    /** What register's PyPI lookups and downloads go through. */
    fetchImpl: typeof fetch;
    probe: WasmProbe;
    fillBuiltins: FillBuiltins;
    packageCacheDir: string;
    importSchemas(
      source: {
        body: string;
        lockfile: LockfileSnapshot | null;
        resources: SkillManifest["resources"];
      },
      signal?: AbortSignal,
    ): Promise<Result<ImportedSchemas, SkillSchemaImportError>>;
  };
}

/** The bare repo, or a configuration error naming the method that needs it. */
export function requireRepo(deps: Pick<DeployDeps, "skillsRepo">, method: string): SkillsRepo {
  if (!deps.skillsRepo) {
    throw new Error(
      `SkillRunner.${method}: skillsRepoPath not configured — set SkillRunnerOptions.skillsRepoPath`,
    );
  }
  return deps.skillsRepo;
}

/** The ref `update-ref` compares against when `main` is unborn. */
export const ZERO_SHA = "0000000000000000000000000000000000000000";
