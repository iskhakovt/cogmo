import { err, type Result, ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import { computeNextRun } from "../agent/scheduling/cron.js";
import type { Transactor } from "../db/index.js";
import { defaultSkillsImage } from "../env.js";
import type { McpStore } from "../mcp/store/index.js";
import type { SandboxClient, SessionSandbox } from "../sandbox/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { describeError } from "../util/describe-error.js";
import { importRoots } from "./ast-classifier.js";
import { BUILD_CAPABILITIES } from "./capabilities.js";
import type { CpythonChecks } from "./cpython-checks.js";
import type { DirectCtxHttpOptions } from "./ctx-http.js";
import {
  type DeregisterResult,
  deregisterSkill,
  type EnableResult,
  enableSkill,
} from "./deploy/activation.js";
import { approveDeploy, type ShowsDeployWhole } from "./deploy/approve.js";
import { checkRegisterDryRun } from "./deploy/check-register-dry-run.js";
import { type DenyDeployError, denyDeploy } from "./deploy/deny.js";
import type { DeployDeps, DeployDrafts } from "./deploy/deploy-deps.js";
import { type DeployOutcome, loadDeployOutcome } from "./deploy/load-deploy-outcome.js";
import type { SkillDeployOrigin } from "./deploy/origin.js";
import { registerSkill } from "./deploy/register.js";
import {
  type RegisterDraftCommitOpts,
  type RegisterDraftCommitResult,
  registerDraftCommit,
} from "./deploy/register-draft-commit.js";
import type { RegisterDryRun, RegisterResult } from "./deploy/register-result.js";
import { rollbackSkill } from "./deploy/rollback.js";
import {
  type RollbackDeployError,
  type RolledBack,
  rollbackDeploy,
} from "./deploy/rollback-deploy.js";
import type { LockfileSnapshot } from "./deps.js";
import { type LockfileCompiler, makeSandboxLockfileCompiler } from "./deps.js";
import { confinedSandbox } from "./egress/confined-sandbox.js";
import type { RunEgress } from "./egress/run-egress.js";
import { type InvokeDeps, invokeSkill } from "./invoke/invoke.js";
import { type LoadedRunResult, loadRunResult } from "./invoke/load-run-result.js";
import type { SkillRunResult } from "./invoke/run-result.js";
import { mapManifestResourceLimits } from "./invoke/runtime.js";
import type { ClaimRun } from "./invoke/start-run.js";
import { LazyWarmPool, type WarmPoolSizing } from "./invoke/warm-pool.js";
import type { SkillInvokeRejection } from "./invoke-rejection.js";
import {
  type ListingDeps,
  listAllSkills,
  listToolDefs,
  type SkillSummary,
  type SkillToolDef,
} from "./listing.js";
import { loadBundledPackages } from "./pyodide-compat.js";
import { readOriginUrl } from "./repo.js";
import type { SkillRunAs } from "./run-as.js";
import { type RegisterForTestsParams, seedSkillForTests } from "./seed-for-tests.js";
import { recordedSkillsRepo } from "./skill-files.js";
import { SkillSourceCache } from "./source-cache.js";
import type {
  SkillRow,
  SkillRunIdentity,
  SkillRunTrigger,
  SkillStore,
  SkillsMirrorFailure,
  SkillsMirrorStatus,
} from "./store/index.js";
import type { SkillManifest } from "./types.js";
import { wallClockSOf } from "./wall-clock.js";
import { makeSandboxCpythonChecks } from "./worker-container/check-session.js";
import {
  type ContainerSchemaImporter,
  makeSandboxSchemaImporter,
} from "./worker-container/schema-import.js";
import { makeSandboxSkillTests } from "./worker-container/test-session.js";
import {
  createWasmProbe,
  createWasmSchemaImporter,
  DEFAULT_WASM_MEMORY_MB,
  pyodideDistDir,
  wasmSchemaImportTimeoutMs,
} from "./worker-wasm/host.js";
import { resolveSkillWasmPackages, type SkillPackageSource } from "./worker-wasm/skill-packages.js";
import type {
  FillBuiltins,
  WasmPackages,
  WasmPackagesError,
  WasmProbe,
  WasmSchemaImporter,
} from "./worker-wasm/wasm.js";
import { ensureWasmPackages, fillBuiltinCache } from "./worker-wasm/wheel-cache.js";

export type {
  DeregisterResult,
  EnableResult,
} from "./deploy/activation.js";
export type { DenyDeployError } from "./deploy/deny.js";
export type { SkillActor, SkillDeployOrigin } from "./deploy/origin.js";
export type { RegisterDryRun, RegisterResult } from "./deploy/register-result.js";
export type { SkillRunResult } from "./invoke/run-result.js";
export type { SkillSummary, SkillToolDef } from "./listing.js";
export type { RegisterForTestsParams } from "./seed-for-tests.js";

/**
 * Default container-tier image when the constructor doesn't override it.
 * Production wiring always passes `containerImage:
 * env.COGMO_SKILLS_IMAGE`, so this default only matters for tests that
 * construct a runner without an explicit image AND actually invoke a
 * container skill (the integration test does the latter — it overrides).
 * Shares the helper with `env.ts` so the two never drift.
 */
const DEFAULT_CONTAINER_IMAGE = defaultSkillsImage();

/** How the skills remote stands to local `main`, and why the last push failed. */
export interface SkillsMirrorView {
  status: SkillsMirrorStatus;
  lastFailure: SkillsMirrorFailure | null;
}

/**
 * Public contract for the skills runtime: the deploy pipeline (`register` /
 * `approveDeploy` / `denyDeploy` / `rollback`), activation (`deregister` /
 * `enable`), listing, and invocation. The interface is the boundary the CLI,
 * agent tool, and dynamic-tool registrar all depend on.
 */
export interface SkillRunner {
  /**
   * `origin` decides who a schedule the request puts live runs as.
   *
   * `signal` is checked at the start and just before the deploy transaction,
   * and register's sandbox sessions (the lockfile compile, the install, the
   * CPython checks, the schema import, the tests) honour it throughout. An abort seen by then
   * stops the deploy: `register` rejects with the signal's reason, leaving
   * main and the branch as they were. It is not a wall-clock cap: work that
   * takes no signal (local git, the classifier, PyPI lookups) runs to its end
   * first. Once the transaction has started, an abort only cuts the mirror
   * push short.
   */
  register(opts: {
    branch: string;
    origin: SkillDeployOrigin;
    signal?: AbortSignal;
  }): Promise<RegisterResult>;
  /**
   * Register's checks on `sha`, without its deploy (design/skills-deploy.md → Dry
   * run). An abort of `signal` throws its reason, as `register`'s does.
   */
  checkRegister(opts: {
    sha: string;
    /** For a draft's commit, the manifest its owner approved. */
    approved: SkillManifest | null;
    signal: AbortSignal;
  }): Promise<RegisterDryRun>;
  /** Register the commit a draft's task published; its deploy waits for the owner. */
  registerDraft(opts: RegisterDraftCommitOpts): Promise<RegisterDraftCommitResult>;
  /**
   * A `user` origin is also recorded as the deploy's `approved_by`. One that
   * `showsWhole` refuses is rejected as `MORE_THAN_SHOWN_AT_APPROVE`.
   */
  approveDeploy(opts: {
    pendingId: string;
    origin: SkillDeployOrigin;
    showsWhole?: ShowsDeployWhole;
  }): Promise<RegisterResult>;
  /** `not_found` or `not_pending` (with the row's status) when nothing was pending to deny. */
  denyDeploy(opts: { pendingId: string; reason?: string }): Promise<Result<void, DenyDeployError>>;
  rollback(opts: {
    name: string;
    toGitSha: string;
    origin: SkillDeployOrigin;
  }): Promise<RegisterResult>;
  /**
   * Roll back the edit deploy `deployId` made, as its live message's Roll
   * back button names it.
   */
  rollbackDeploy(opts: {
    deployId: string;
    origin: SkillDeployOrigin;
  }): Promise<Result<RolledBack, RollbackDeployError>>;
  /** What deploy `deployId`'s message shows, or null when it has none to post. */
  loadDeployOutcome(deployId: string): Promise<DeployOutcome | null>;
  /** What a scheduled run returned, as its message says it, and who it ran for. */
  loadRunResult(runId: string): Promise<LoadedRunResult>;
  /**
   * How the skills remote stands to local `main`, or null when the skills
   * repo has no `origin` (design/skills.md → Repo location → Mirror state).
   */
  mirrorStatus(): Promise<SkillsMirrorView | null>;
  /**
   * Soft-disable a skill. Idempotent on already-disabled rows (returns
   * `kind: "deregistered"` either way — soft-disable already supports
   * the no-op case at the store layer). A disabled schedule runs as no
   * one, so its run-as identity clears. See {@link DeregisterResult}.
   */
  deregister(opts: { name: string }): Promise<DeregisterResult>;
  /**
   * Re-activate a soft-disabled skill. Refuses if the skill was never live
   * at its current `gitSha` (denied-on-first-deploy case) — re-enabling
   * would otherwise smuggle un-approved code past the approval gate.
   * Idempotent: enabling an already-enabled skill returns `already_enabled`
   * rather than erroring. A schedule it puts live runs as `origin` says,
   * like a deploy's. See {@link EnableResult}.
   */
  enable(opts: { name: string; origin: SkillDeployOrigin }): Promise<EnableResult>;

  /**
   * Every skill, disabled ones included, each with its pending deploy. The
   * operator surfaces (`/skills`, `cogmo skills list`) read it: a disabled
   * row stays visible so the operator can `enable` it back, and a pending
   * first deploy, whose row is disabled, shows its id for `approve`.
   */
  listAll(): Promise<readonly SkillSummary[]>;
  /**
   * Like {@link list} but loads the per-skill manifest from git so each entry
   * carries the description + input JSON Schema needed for LLM tool
   * registration. One filesystem read per skill, deduped by `(name, gitSha)`
   * via the runner's internal source cache — turn-N rebuild reuses turn-(N-1)
   * cache entries when SHAs match.
   */
  listToolDefs(): Promise<readonly SkillToolDef[]>;
  invoke(opts: {
    name: string;
    inputs: unknown;
    trigger?: SkillRunTrigger;
    /**
     * Deterministic-per-fire token. When provided, `runner.invoke` honours
     * the Stripe-pattern recovery_point state machine: a retry with the
     * same key resolves to the existing run row and replays only the
     * pending phase (or returns the cached terminal result). When omitted,
     * the invocation is one-shot — no idempotency guarantee, no
     * cross-attempt deduplication.
     *
     * Suggested key shapes (deterministic across retries of the same
     * logical fire):
     *   - cron-fire: `skill-cron:${skillId}:${scheduledFor}`
     *   - agent-loop tool call: `skill-tool:${ToolCallContext.idempotencyKey}`
     *
     * See design/skills-runs.md → At-most-once invocation.
     */
    idempotencyKey?: string;
    /** Who the run acts for: `ctx.user()`, and the services `ctx.memory` / `ctx.files` reach. */
    runAs: SkillRunAs;
    /** Claims the cron fire the run is for, in the transaction that writes its row. */
    claim?: ClaimRun;
    /** Aborted before the run row is written: the invocation throws its reason and writes no row. */
    signal?: AbortSignal;
  }): Promise<Result<SkillRunResult, SkillInvokeRejection>>;
}

export interface SkillRunnerOptions {
  store: SkillStore;
  runInTx: Transactor;
  /** The skill drafts a deploy is checked against, and moves. */
  drafts: DeployDrafts;
  secretsStore: SecretsStore;
  /** Says which secrets are a private tool server's, which no skill gets. */
  mcpStore: Pick<McpStore, "listServers">;
  /** IANA timezone: `ctx.user().timezone`, and the zone manifest schedules fire in. */
  userTimezone: string;
  /** The install owner with the default profile — what an `owner` origin runs as. */
  defaultRunAs: SkillRunIdentity;
  /**
   * Path to the bare skills repo (`$COGMO_SKILLS_PATH`). Required for the
   * register / rollback flows that read skills from git and advance
   * `refs/heads/main` via `git update-ref`; reads go through the layout
   * commit boot recorded. Tests that only exercise `__registerForTests` +
   * `invoke` may omit this; calling `register` / `rollback` without it
   * throws a clear error.
   */
  skillsRepoPath?: string;
  /** Pyodide package cache directory, which the host fills and wasm children read. */
  pyodidePackageCacheDir: string;
  /**
   * The wasm tier's other host-side directories: the published wheel directories and
   * the children's process-group records (design/skills-runtime.md → Wasm-tier boundary).
   */
  wasm: {
    wheelsRoot: string;
    childrenDir: string;
    /** Tests inject a probe that spawns no child. */
    probe?: WasmProbe;
    /**
     * Tests inject a fetch that reaches no network: what the host downloads
     * built-ins from Pyodide's CDN and wheels from PyPI with.
     */
    fetchImpl?: typeof fetch;
    /** Tests inject a resolver that reaches no network. */
    resolvePackages?: (
      lockfile: LockfileSnapshot,
      signal?: AbortSignal,
    ) => Promise<Result<WasmPackages, WasmPackagesError>>;
    /** Tests inject a schema importer that spawns no child. */
    schemaImporter?: WasmSchemaImporter;
  };
  /**
   * Tests inject a container-tier schema importer that starts no session.
   * Otherwise register imports container skills over `registerSandbox`.
   */
  containerSchemaImporter?: ContainerSchemaImporter;
  /** Tests inject CPython checks that start no session; otherwise they run over `registerSandbox`. */
  cpythonChecks?: CpythonChecks;
  /**
   * The server's release version (`ReleaseToolchain.version`), which register
   * compares the CPython checks' toolchain version against.
   */
  releaseVersion: string;
  /**
   * Sandbox handle for running container-tier skills. Optional —
   * deployments without `SANDBOX_RUNTIME` set leave it undefined; container
   * skills are then rejected with `sandbox_unavailable` at invoke time.
   * Wasm-tier (Pyodide) skills work either way.
   */
  sandbox?: SandboxClient;
  /**
   * Where register's and approve's sessions run: the lockfile compile, the
   * install, the CPython checks, the container schema import and the tests. `cogmo serve`
   * passes its `sandbox`; `cogmo skills` passes its own client and no
   * `sandbox`, so a container-tier run stays off it. Undefined when no
   * backend is configured: register then skips the compile and the checks
   * (design/skills-deploy.md → Register-time CPython checks → The CLI's sandbox).
   */
  registerSandbox?: SessionSandbox;
  /**
   * Image for container-tier skills. Defaults to the cogmo-skills image,
   * `COGMO_SKILLS_IMAGE`'s own default (`defaultSkillsImage()`).
   */
  containerImage?: string;
  /**
   * Named Docker volume that holds per-lockfile-hash skill virtualenvs.
   * Every container worker and one-shot mounts it read-only; only a
   * populate session writes it.
   * Production wiring sets this from
   * `env.COGMO_SKILLS_DEPS_VOLUME`. Omit for tests / wasm-only paths
   * that don't need the cache.
   */
  depsCacheVolumeName?: string;
  /**
   * Pool sizing overrides. Defaults from `DEFAULT_POOL_OPTIONS` are tuned
   * for personal scale (min=1, max=3, recycle every 500 tasks or 24h).
   * Tests can shrink to `min: 0` to avoid eager-spawning a worker on
   * `create()`.
   */
  poolOptions?: WarmPoolSizing;
  /**
   * Clock override for testability. Used by the lifecycle paths
   * (`register` / `approveDeploy` / `rollback`) that seed `next_run_at`
   * from the manifest's cron. Defaults to `() => new Date()`. Matches the
   * `now` injection on the cron ticker — keeps the test surface uniform
   * across the module.
   */
  clock?: () => Date;
  /**
   * Lockfile compiler used at register / approve / rollback to re-resolve
   * the manifest's `dependencies` and byte-compare against the committed
   * `requirements.lock`. Mismatch fails the deploy with a clear stale-
   * lockfile error.
   *
   * Defaults to a {@link makeSandboxLockfileCompiler} backed by
   * `registerSandbox` + `containerImage`. When the deployment has no
   * sandbox (wasm-only deployments, or test paths that omit
   * `registerSandbox`), the field is undefined and the runner downgrades to
   * "presence + hash only" — lockfile must exist and parse, but the
   * resolver isn't re-run. Set explicitly in tests to swap a stub.
   */
  lockfileCompiler?: LockfileCompiler;
  /**
   * The network `ctx.http` reaches, passed to every `DefaultCtxHandler`
   * the runner builds — so it covers both tiers, while a container skill's
   * own sockets stay on the real network. Omit in production for real DNS
   * and the global `fetch`. The allowlist and address checks run against
   * whatever this answers.
   *
   * Both halves or neither: a resolver alone would pass the address guard
   * on its own answer while the global `fetch` connects wherever the name
   * really points.
   */
  ctxHttp?: Required<Pick<DirectCtxHttpOptions, "resolveHost" | "fetch">>;
  /**
   * The egress proxy as the only way out of `ctx.http`, in place of `ctxHttp`,
   * and of container-tier workers; omitted where it is off.
   */
  egress?: RunEgress;
  /**
   * Whether some process's egress listener is up, which the classifier
   * records; omitted, none is.
   */
  isEgressListening?: () => Promise<boolean>;
}

/**
 * The {@link SkillRunner} a deployment builds: wires one source cache, one
 * warm pool and the deploy and invoke use cases over the same store.
 */
export class SkillRunnerImpl implements SkillRunner {
  #deploy: DeployDeps;
  #invoke: InvokeDeps;
  #listing: ListingDeps;
  #warmPool: LazyWarmPool;

  private constructor(opts: SkillRunnerOptions) {
    const containerImage = opts.containerImage ?? DEFAULT_CONTAINER_IMAGE;
    const depsCacheVolumeName = opts.depsCacheVolumeName;
    const clock = opts.clock ?? (() => new Date());
    const skillsRepo =
      opts.skillsRepoPath === undefined
        ? undefined
        : recordedSkillsRepo(opts.skillsRepoPath, () =>
            opts.runInTx((tx) => opts.store.getLayoutCommitSha(tx)),
          );
    const sourceCache = new SkillSourceCache(skillsRepo);
    const packageCacheDir = opts.pyodidePackageCacheDir;
    const wasm = opts.wasm;
    const distDir = pyodideDistDir();
    const probe =
      wasm.probe ?? createWasmProbe({ pyodideDistDir: distDir, childrenDir: wasm.childrenDir });
    const fetchImpl = wasm.fetchImpl ?? fetch;
    const resolvePackages =
      wasm.resolvePackages ??
      (async (
        lockfile: LockfileSnapshot,
        signal?: AbortSignal,
      ): Promise<Result<WasmPackages, WasmPackagesError>> => {
        const bundled = await loadBundledPackages();
        if (bundled.isErr()) {
          return err({ kind: "bundled_unreadable", message: bundled.error.message });
        }
        return ensureWasmPackages(
          { fetchImpl, bundled: bundled.value },
          { lockfile, packageCacheDir, wheelsRoot: wasm.wheelsRoot, ...(signal && { signal }) },
        );
      });
    // The register's boundary probe loads from the cache this fills, staged
    // and verified as a run's built-ins are.
    const fillBuiltins: FillBuiltins = async (names, cacheOpts) => {
      const bundled = await loadBundledPackages();
      if (bundled.isErr()) return err(bundled.error);
      return fillBuiltinCache({ fetchImpl, bundled: bundled.value }, { names, ...cacheOpts });
    };
    const resolveWasmPackages = (
      source: SkillPackageSource,
      signal?: AbortSignal,
    ): Promise<Result<WasmPackages, WasmPackagesError>> =>
      resolveSkillWasmPackages(
        {
          resolveLockfile: resolvePackages,
          fillBuiltins: (names, fillSignal) =>
            fillBuiltins(names, { packageCacheDir, ...(fillSignal && { signal: fillSignal }) }),
          importRoots: (body) => ResultAsync.fromPromise(importRoots(body), describeError),
        },
        { ...source, ...(signal && { signal }) },
      );
    const schemaImporter =
      wasm.schemaImporter ??
      createWasmSchemaImporter({ pyodideDistDir: distDir, childrenDir: wasm.childrenDir });
    // Register's import loads what a run of the skill loads, so it publishes
    // the packages the first run would otherwise fetch.
    const importSchemas: DeployDeps["wasm"]["importSchemas"] = async (source, signal) => {
      const packages = await resolveWasmPackages(
        { lockfile: source.lockfile ?? undefined, body: source.body },
        signal,
      );
      if (packages.isErr()) return err({ kind: "packages", error: packages.error });
      return schemaImporter.importSchemas({
        body: source.body,
        packages: packages.value,
        packageCacheDir,
        memoryMb: source.resources?.memory_mb ?? DEFAULT_WASM_MEMORY_MB,
        timeoutMs: wasmSchemaImportTimeoutMs(wallClockSOf("wasm", source.resources)),
        ...(signal && { signal }),
      });
    };
    // Behind the proxy, no skills session is created with another way out.
    const confined = (sandbox: SessionSandbox) =>
      opts.egress ? confinedSandbox(sandbox) : sandbox;
    const registerSandbox = opts.registerSandbox && confined(opts.registerSandbox);
    const egress = opts.egress?.containers;
    const containerImporter =
      opts.containerSchemaImporter ??
      (registerSandbox
        ? makeSandboxSchemaImporter({
            sandbox: registerSandbox,
            image: containerImage,
            depsCacheVolumeName,
            egress,
          })
        : undefined);
    const cpythonChecks =
      opts.cpythonChecks ??
      (registerSandbox
        ? makeSandboxCpythonChecks({
            sandbox: registerSandbox,
            image: containerImage,
            depsCacheVolumeName,
            egress,
          })
        : undefined);
    const skillTests = registerSandbox
      ? makeSandboxSkillTests({
          sandbox: registerSandbox,
          image: containerImage,
          depsCacheVolumeName,
          egress,
        })
      : undefined;
    const containerSchemas: DeployDeps["containerSchemas"] =
      containerImporter === undefined
        ? undefined
        : {
            installsDependencies: depsCacheVolumeName !== undefined,
            importSchemas: (source, signal) =>
              containerImporter.importSchemas({
                body: source.body,
                lockfile: source.lockfile,
                resourceLimits: mapManifestResourceLimits(source.resources),
                timeoutMs: wallClockSOf("container", source.resources) * 1000,
                ...(source.grant && { grant: source.grant }),
                ...(signal && { signal }),
              }),
          };
    this.#warmPool = new LazyWarmPool({
      image: containerImage,
      depsCacheVolumeName,
      sizing: opts.poolOptions,
      egress,
    });
    this.#deploy = {
      store: opts.store,
      runInTx: opts.runInTx,
      drafts: opts.drafts,
      secretsStore: opts.secretsStore,
      defaultRunAs: opts.defaultRunAs,
      readCapabilities: async () => ({
        ...BUILD_CAPABILITIES,
        egressListener: (await opts.isEgressListening?.()) ?? false,
        bindingsSubstituted: opts.egress !== undefined,
      }),
      egress:
        opts.egress && registerSandbox
          ? {
              runInTx: opts.runInTx,
              store: opts.egress.registerSessions,
              containers: opts.egress.containers,
              listenerId: opts.egress.listenerId,
            }
          : undefined,
      cpythonChecks,
      releaseVersion: opts.releaseVersion,
      skillTests,
      containerSchemas,
      wasm: { fetchImpl, probe, fillBuiltins, packageCacheDir, importSchemas },
      skillsRepo,
      sourceCache,
      // Explicit override wins; otherwise default to a sandbox-backed
      // compiler when register has a sandbox (the cogmo-skills image carries
      // `uv`). Wasm-only deployments fall through to undefined → presence +
      // hash check only.
      lockfileCompiler:
        opts.lockfileCompiler ??
        (registerSandbox
          ? makeSandboxLockfileCompiler({
              sandbox: registerSandbox,
              image: containerImage,
              ...(egress && { egress }),
            })
          : undefined),
      // The first occurrence of the manifest's `schedule` after the current
      // clock tick, in `userTimezone`.
      scheduleNextRunAt: (schedule) =>
        schedule === null ? null : computeNextRun(schedule, opts.userTimezone, clock()),
    };
    this.#listing = { store: opts.store, runInTx: opts.runInTx, sourceCache };
    this.#invoke = {
      store: opts.store,
      runInTx: opts.runInTx,
      owedEvents: opts.drafts.owedEvents,
      secretsStore: opts.secretsStore,
      mcpStore: opts.mcpStore,
      userTimezone: opts.userTimezone,
      sourceCache,
      sandbox: opts.sandbox && confined(opts.sandbox),
      warmPool: this.#warmPool,
      runtime: {
        pyodidePackageCacheDir: packageCacheDir,
        pyodideDistDir: distDir,
        wasmChildrenDir: wasm.childrenDir,
        resolveWasmPackages,
        containerImage,
        depsCacheVolumeName,
        containerEgress: egress,
      },
      ctxHttp: opts.ctxHttp,
      egress: opts.egress,
    };
  }

  static async create(opts: SkillRunnerOptions): Promise<SkillRunnerImpl> {
    // Pool init is deferred to first container invocation — cogmo serve
    // boots independently of sandbox availability. See `LazyWarmPool`.
    return new SkillRunnerImpl(opts);
  }

  /**
   * Dispose the warm pool; `cogmo serve` calls this on exit. Waits for a pool
   * start in flight and disposes what it produces; afterwards a container invoke
   * throws `container pool requested after shutdown`. Idempotent. Wasm workers
   * live for one call and need nothing here.
   */
  shutdown(): Promise<void> {
    return this.#warmPool.shutdown();
  }

  register(opts: {
    branch: string;
    origin: SkillDeployOrigin;
    signal?: AbortSignal;
  }): Promise<RegisterResult> {
    return registerSkill(this.#deploy, opts);
  }

  checkRegister(opts: {
    sha: string;
    approved: SkillManifest | null;
    signal: AbortSignal;
  }): Promise<RegisterDryRun> {
    return checkRegisterDryRun(this.#deploy, opts);
  }

  registerDraft(opts: RegisterDraftCommitOpts): Promise<RegisterDraftCommitResult> {
    return registerDraftCommit(this.#deploy, opts);
  }

  approveDeploy(opts: {
    pendingId: string;
    origin: SkillDeployOrigin;
    showsWhole?: ShowsDeployWhole;
  }): Promise<RegisterResult> {
    return approveDeploy(this.#deploy, opts);
  }

  denyDeploy(opts: { pendingId: string; reason?: string }): Promise<Result<void, DenyDeployError>> {
    return denyDeploy(this.#deploy, opts);
  }

  loadDeployOutcome(deployId: string): Promise<DeployOutcome | null> {
    return loadDeployOutcome(this.#deploy, deployId);
  }

  loadRunResult(runId: string): Promise<LoadedRunResult> {
    return loadRunResult(this.#deploy, runId);
  }

  async rollback(opts: {
    name: string;
    toGitSha: string;
    origin: SkillDeployOrigin;
  }): Promise<RegisterResult> {
    const result = await rollbackSkill(this.#deploy, { ...opts, expectedLiveSha: null });
    return match(result)
      .returnType<RegisterResult>()
      .with({ status: "live_version_moved" }, () => {
        throw new Error("rollback: no expected live sha was given, so none can have moved");
      })
      .with({ status: P.union("live", "pending_approval", "no_op", "rejected") }, (r) => r)
      .exhaustive();
  }

  rollbackDeploy(opts: {
    deployId: string;
    origin: SkillDeployOrigin;
  }): Promise<Result<RolledBack, RollbackDeployError>> {
    return rollbackDeploy(this.#deploy, opts);
  }

  async mirrorStatus(): Promise<SkillsMirrorView | null> {
    const repo = this.#deploy.skillsRepo;
    if (!repo || (await readOriginUrl(repo.path)) === null) return null;
    const mirror = await this.#deploy.runInTx((tx) => this.#deploy.store.getMirror(tx));
    return mirror && { status: mirror.status, lastFailure: mirror.lastFailure };
  }

  deregister(opts: { name: string }): Promise<DeregisterResult> {
    return deregisterSkill(this.#deploy, opts);
  }

  enable(opts: { name: string; origin: SkillDeployOrigin }): Promise<EnableResult> {
    return enableSkill(this.#deploy, opts);
  }

  listAll(): Promise<readonly SkillSummary[]> {
    return listAllSkills(this.#listing);
  }

  listToolDefs(): Promise<readonly SkillToolDef[]> {
    return listToolDefs(this.#listing);
  }

  invoke(opts: {
    name: string;
    inputs: unknown;
    trigger?: SkillRunTrigger;
    idempotencyKey?: string;
    runAs: SkillRunAs;
    claim?: ClaimRun;
    signal?: AbortSignal;
  }): Promise<Result<SkillRunResult, SkillInvokeRejection>> {
    return invokeSkill(this.#invoke, opts);
  }

  /** Seed a live skill without git or the classifier; see {@link RegisterForTestsParams}. */
  __registerForTests(params: RegisterForTestsParams): Promise<SkillRow> {
    return seedSkillForTests(this.#deploy, params);
  }
}
