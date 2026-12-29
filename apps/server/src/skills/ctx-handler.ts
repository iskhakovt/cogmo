import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { describeFileError } from "../agent/files.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { isPrivateServerSecret } from "../mcp/private-server-secret.js";
import type { McpStore } from "../mcp/store/index.js";
import { isEgressCaSecret } from "../secrets/names.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { describeError } from "../util/describe-error.js";
import { loggableError } from "../util/loggable-error.js";
import {
  CTX_CONTRACT,
  type CtxErrorKind,
  type CtxMethod,
  type CtxResultOf,
  type CtxUser,
  isCtxMethod,
} from "./ctx-contract.js";
import type { CtxHttp } from "./ctx-http.js";
import type { CtxFailure, CtxHandler } from "./dispatcher.js";
import { type EgressMask, MASKED_CREDENTIAL } from "./egress/credential.js";
import { parseHttpUrl } from "./http-destination.js";
import type { SkillRunServices } from "./run-as.js";
import { boundSecrets, secretName } from "./secret-binding.js";
import type { SkillManifest } from "./types.js";
import { wallClockSOf } from "./wall-clock.js";

const log = logger.child({ component: "skills.ctx" });

export interface DefaultCtxHandlerOptions {
  manifest: SkillManifest;
  /** `skill_runs.id` — every persisted ctx_call is scoped to this row. */
  runId: string;
  /** The user the run acts for — what `ctx.user()` returns. */
  user: CtxUser;
  secretsStore: SecretsStore;
  /** Says which secrets are a private tool server's, which no skill gets. */
  mcpStore: Pick<McpStore, "listServers">;
  runInTx: Transactor;
  /**
   * The run's scoped services. `ctx.memory` gets the scoping the agent's own
   * memory tools get — the profile's `memoryScope`, the restricted-class
   * exclusion, and writes staged for the Observer; `ctx.files` is the same
   * workspace the agent's file tools use.
   */
  service: SkillRunServices;
  /**
   * Persists the call to `skill_context_calls` (target name only — never
   * value). Injected as a function so the handler doesn't require the full
   * `SkillStore`; the runner binds this to `SkillStore.recordContextCall`.
   */
  recordContextCall: (call: {
    runId: string;
    /** A method outside `CTX_CONTRACT` is recorded as the worker named it. */
    method: string;
    target: string | null;
    ok: boolean;
    error: string | null;
  }) => Promise<void>;
  /** Pluggable clock for deterministic tests. Returns ISO-8601 UTC timestamp. */
  now?: () => string;
  /** What `ctx.http` sends through. */
  http: CtxHttp;
  /** Told each raw value `ctx.secrets.get` is about to give the skill. */
  secretIssued: (value: string) => void;
  /**
   * What the skill gets for a bound secret, which the egress proxy fills in;
   * undefined with the proxy off, where a bound secret is given as its value.
   */
  placeholder: ((name: string) => string) | undefined;
  /**
   * Hides the run's egress credential, which a container-tier skill holds, in
   * what it stores and logs and what is audited; undefined with the egress
   * proxy off.
   */
  egressMask: EgressMask | undefined;
}

/**
 * The timeout is held under the skill's own `wall_clock_s`, less a margin:
 * the wall clock kills the whole task, where a hung request should fail as a
 * catchable error and leave the skill free to continue.
 */
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
/**
 * Headroom between a request timing out and the worker being terminated.
 * The wall clock kills the task outright, so a request allowed to run
 * right up to it never surfaces as the catchable `timeout` error this
 * method promises — the skill just disappears mid-call.
 */
const HTTP_TIMEOUT_WALL_CLOCK_MARGIN_MS = 5_000;

/**
 * A served call: its value, and the target its audit row names. `recorded`
 * when the egress proxy wrote the call's row already.
 */
interface Served {
  value: unknown;
  target: string | null;
  recorded?: boolean;
}

/**
 * A refused call. The audit row records `auditAs` when set, else `kind`:
 * a host outside `network.allow` raises `blocked_destination` but is
 * audited as `not_in_allowlist`, the policy that refused it.
 */
interface Refusal {
  kind: CtxErrorKind;
  message: string;
  target: string | null;
  auditAs?: string;
  recorded?: boolean;
}

type Outcome = Result<Served, Refusal>;

/** `method`'s answer, typed by the contract, which the skill receives. */
function served<M extends CtxMethod>(
  _method: M,
  value: CtxResultOf<M>,
  target: string | null,
): Outcome {
  return ok({ value, target });
}

function refused(
  kind: CtxErrorKind,
  message: string,
  target: string | null,
  auditAs?: string,
): Outcome {
  return err({ kind, message, target, ...(auditAs !== undefined && { auditAs }) });
}

/**
 * Resolves `ctx.*` RPCs from a worker against host services. Every call:
 * (1) validates the args against a per-method schema, (2) enforces
 * manifest-declared allowlists, (3) hits the host service, (4) persists to
 * `skill_context_calls` (target name only — never value), (5) returns the
 * value or a typed refusal the worker raises as a Python `CtxError`. A host
 * service that throws is not a refusal: it propagates, unaudited, and the
 * dispatcher answers it as `internal`.
 */
export class DefaultCtxHandler implements CtxHandler {
  #manifest: SkillManifest;
  #runId: string;
  #user: CtxUser;
  #secretsStore: SecretsStore;
  #mcpStore: DefaultCtxHandlerOptions["mcpStore"];
  #runInTx: Transactor;
  #memory: SkillRunServices["memory"];
  #files: SkillRunServices["files"];
  #recordContextCall: DefaultCtxHandlerOptions["recordContextCall"];
  #now: () => string;
  #http: CtxHttp;
  #secretIssued: DefaultCtxHandlerOptions["secretIssued"];
  #placeholder: DefaultCtxHandlerOptions["placeholder"];
  #egressMask: EgressMask | undefined;
  #boundSecrets: ReadonlySet<string>;
  #declaredSecrets: ReadonlySet<string>;

  constructor(opts: DefaultCtxHandlerOptions) {
    this.#manifest = opts.manifest;
    this.#runId = opts.runId;
    this.#user = opts.user;
    this.#secretsStore = opts.secretsStore;
    this.#mcpStore = opts.mcpStore;
    this.#runInTx = opts.runInTx;
    this.#memory = opts.service.memory;
    this.#files = opts.service.files;
    this.#recordContextCall = opts.recordContextCall;
    this.#now = opts.now ?? (() => new Date().toISOString());
    this.#http = opts.http;
    this.#secretIssued = opts.secretIssued;
    this.#placeholder = opts.placeholder;
    this.#egressMask = opts.egressMask;
    this.#declaredSecrets = new Set(opts.manifest.secrets.map(secretName));
    this.#boundSecrets = new Set(boundSecrets(opts.manifest.secrets).map(({ name }) => name));
  }

  async handle(call: { method: string; args: unknown }): Promise<Result<unknown, CtxFailure>> {
    const outcome = isCtxMethod(call.method)
      ? await this.#dispatch(call.method, this.#masked(call.method, call.args))
      : refused("unknown_method", `unknown ctx method: ${call.method}`, null);
    const row = outcome.match(
      ({ target, recorded }) => ({ target, recorded, error: null }),
      ({ target, recorded, kind, auditAs }) => ({ target, recorded, error: auditAs ?? kind }),
    );
    if (row.recorded !== true) await this.#audit(call.method, row.target, row.error);
    return outcome.map(({ value }) => value).mapErr(({ kind, message }) => ({ kind, message }));
  }

  /**
   * Refuse unless the manifest declares `effect` and `path` holds no egress
   * credential, which `#masked` has replaced by then. Masked, two paths could
   * be one file.
   */
  #requirePath(
    method: CtxMethod,
    effect: SkillManifest["effects"][number],
    path: string | null,
  ): Result<void, Refusal> {
    return this.#requireEffect(method, effect, path).andThen(() =>
      this.#egressMask !== undefined && path?.includes(MASKED_CREDENTIAL)
        ? err({
            kind: "invalid_args" as const,
            message: `${method} takes no path with the run's egress credential in it`,
            target: path,
          })
        : ok(undefined),
    );
  }

  /**
   * `args` with the run's egress credential hidden, so that no memory, file or
   * log line keeps it. A request goes out as the skill wrote it: only its
   * audit row is Cogmo's to keep.
   */
  #masked(method: CtxMethod, args: unknown): unknown {
    return this.#egressMask === undefined || method === "http.request"
      ? args
      : this.#egressMask.json(args);
  }

  #dispatch(method: CtxMethod, args: unknown): Promise<Outcome> {
    return match(method)
      .with("secrets.get", () => this.#secretsGet(args))
      .with("memory.recall", () => this.#memoryRecall(args))
      .with("memory.remember", () => this.#memoryRemember(args))
      .with("files.read", () => this.#filesRead(args))
      .with("files.write", () => this.#filesWrite(args))
      .with("files.list", () => this.#filesList(args))
      .with("now", async () => this.#noArgs("now", args, () => served("now", this.#now(), null)))
      .with("user", async () => this.#noArgs("user", args, () => served("user", this.#user, null)))
      .with("log.info", async () => this.#logInfo(args))
      .with("http.request", () => this.#httpRequest(args))
      .exhaustive();
  }

  /** `serve()`, for a method that takes no arguments, once `args` holds none. */
  #noArgs(method: "now" | "user", args: unknown, serve: () => Outcome): Outcome {
    return CTX_CONTRACT[method].args.safeParse(args).success
      ? serve()
      : refused("invalid_args", `${method} takes no arguments`, null);
  }

  /** Refuse unless the manifest declares `effect`. */
  #requireEffect(
    method: CtxMethod,
    effect: SkillManifest["effects"][number],
    target: string | null,
  ): Result<void, Refusal> {
    return this.#manifest.effects.includes(effect)
      ? ok(undefined)
      : err({
          kind: "missing_effect",
          message: `${method} requires effects: [${effect}] in SKILL.md`,
          target,
        });
  }

  async #secretsGet(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["secrets.get"].args.safeParse(args);
    if (!parsed.success) {
      return refused("invalid_args", "secrets.get expects { name: string }", null);
    }
    const name = parsed.data.name;
    if (!this.#declaredSecrets.has(name)) {
      return refused(
        "not_in_allowlist",
        `secret '${name}' is not declared in SKILL.md frontmatter`,
        name,
      );
    }
    // Whatever the manifest declares: the key would sign for any host a worker trusts.
    if (isEgressCaSecret(name)) {
      return refused("not_in_allowlist", `secret '${name}' is Cogmo's own`, name);
    }
    const placeholder = this.#boundSecrets.has(name) ? this.#placeholder?.(name) : undefined;
    const { reserved, value } = await this.#runInTx(async (tx) => {
      if (await isPrivateServerSecret(tx, this.#mcpStore, name)) {
        return { reserved: true, value: undefined };
      }
      return {
        reserved: false,
        value: placeholder === undefined ? await this.#secretsStore.getSecret(tx, name) : undefined,
      };
    });
    if (reserved) {
      return refused("not_in_allowlist", `secret '${name}' belongs to a private tool server`, name);
    }
    // Its value is not looked up: the proxy refuses the request that needs one with
    // no value, so that the run ends as that and not as the skill's own error.
    if (placeholder !== undefined) return served("secrets.get", placeholder, name);
    if (value === undefined) {
      return refused("secret_not_found", `secret '${name}' is declared but not configured`, name);
    }
    this.#secretIssued(value);
    return served("secrets.get", value, name);
  }

  async #memoryRecall(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["memory.recall"].args.safeParse(args);
    if (!parsed.success) {
      return refused(
        "invalid_args",
        "memory.recall expects { query: string, limit?: number }",
        null,
      );
    }
    const allowed = this.#requireEffect("memory.recall", "reads_memory", null);
    if (allowed.isErr()) return err(allowed.error);
    const result = await this.#memory.recall(parsed.data.query);
    // Hindsight's RecallOptions takes `maxTokens`, not a per-item count.
    // The Python-facing `limit` is "max number of memories" — apply it
    // client-side after the recall returns. This also caps payload size
    // when the backend returns more than the skill asked for.
    const limit = parsed.data.limit;
    const sliced = limit === undefined ? result.memories : result.memories.slice(0, limit);
    return served(
      "memory.recall",
      { memories: sliced.map((m) => ({ content: m.content, type: m.type })) },
      null,
    );
  }

  async #memoryRemember(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["memory.remember"].args.safeParse(args);
    if (!parsed.success) {
      return refused(
        "invalid_args",
        "memory.remember expects { content: string, tags?: string[] }",
        null,
      );
    }
    const allowed = this.#requireEffect("memory.remember", "writes_memory", null);
    if (allowed.isErr()) return err(allowed.error);
    // Staged for the Observer to classify and tag, as `source = 'skill'` with
    // the skill's name. The skill's own tags reach it only as context, beside
    // the name, so a fact a skill fetched is not read as the user's.
    const skillName = this.#manifest.name;
    const tags = parsed.data.tags ?? [];
    const fromSkill = `from skill '${skillName}'`;
    const staged = await this.#memory.stageRetain(parsed.data.content, {
      context: tags.length > 0 ? `${fromSkill}, tagged ${tags.join(", ")}` : fromSkill,
      source: "skill",
      skillName,
    });
    return staged.isErr()
      ? refused(
          "write_failed",
          "the run's profile is private, so nothing from it goes to long-term memory",
          null,
        )
      : served("memory.remember", null, null);
  }

  // A workspace operation's own failure (a missing file, a quota) is the
  // skill's to handle, so it refuses rather than throwing.

  async #filesRead(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["files.read"].args.safeParse(args);
    if (!parsed.success)
      return refused("invalid_args", "files.read expects { path: string }", null);
    const { path } = parsed.data;
    const allowed = this.#requirePath("files.read", "reads_filesystem", path);
    if (allowed.isErr()) return err(allowed.error);
    try {
      const read = await this.#files.read(path);
      return read.isErr()
        ? refused("read_failed", describeFileError(read.error), path)
        : served("files.read", read.value, path);
    } catch (e) {
      return refused("read_failed", describeError(e), path);
    }
  }

  async #filesWrite(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["files.write"].args.safeParse(args);
    if (!parsed.success) {
      return refused("invalid_args", "files.write expects { path: string, content: string }", null);
    }
    const { path, content } = parsed.data;
    const allowed = this.#requirePath("files.write", "writes_filesystem", path);
    if (allowed.isErr()) return err(allowed.error);
    try {
      const written = await this.#files.write(path, content);
      return written.isErr()
        ? refused("write_failed", describeFileError(written.error), path)
        : served("files.write", null, path);
    } catch (e) {
      return refused("write_failed", describeError(e), path);
    }
  }

  async #filesList(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["files.list"].args.safeParse(args);
    if (!parsed.success)
      return refused("invalid_args", "files.list expects { prefix?: string }", null);
    const prefix = parsed.data.prefix ?? null;
    const allowed = this.#requirePath("files.list", "reads_filesystem", prefix);
    if (allowed.isErr()) return err(allowed.error);
    try {
      const entries = await this.#files.list(parsed.data.prefix);
      return served(
        "files.list",
        {
          entries: entries.map((e) => ({
            path: e.path,
            size: e.size,
            last_modified: e.lastModified.toISOString(),
          })),
        },
        prefix,
      );
    } catch (e) {
      return refused("list_failed", describeError(e), prefix);
    }
  }

  /**
   * Request timeout, held under the skill's own wall clock so a hung
   * request fails as an error the skill can catch rather than as a
   * terminated worker. A caller asking for longer than the task will
   * live gets the shorter of the two.
   */
  #httpTimeoutMs(requested: number | undefined): number {
    const wallClockMs = wallClockSOf(this.#manifest.tier, this.#manifest.resources) * 1000;
    // Sized against the whole budget rather than what is left of it. The
    // accurate elapsed figure needs the moment the task reached a runtime,
    // and the only timestamps available here precede a container pool
    // acquisition that can itself consume most of the budget — counting
    // from one of those makes every request on a cold pool believe it has
    // nothing left. Erring long instead means a request begun late can be
    // killed with the worker rather than returning a timeout, which is
    // what any long operation does today; erring short would break the
    // common case outright. Tracked in todo.md.
    // Proportional below a 25s budget, so a manifest asking for a short
    // wall clock keeps a usable share of it. A flat margin subtracts the
    // whole budget once the two are close, and every request in such a
    // skill then fails at resolution reporting a timeout that reads like
    // a network fault.
    const margin = Math.min(HTTP_TIMEOUT_WALL_CLOCK_MARGIN_MS, Math.floor(wallClockMs / 5));
    const ceiling = Math.max(1, wallClockMs - margin);
    return Math.min(requested ?? DEFAULT_HTTP_TIMEOUT_MS, ceiling);
  }

  /**
   * Outbound HTTP on behalf of a wasm skill.
   *
   * Pyodide has no sockets, so `urllib` / `http.client` cannot work inside
   * the WASM sandbox at all. Routing through the host is what gives the wasm tier
   * a network path, and it puts every request at a point the skill cannot
   * reach around: the destination is matched against the manifest's
   * `network.allow` list, judged again by resolved address, and audited, by
   * the host itself or by the egress proxy it sends through.
   * A container skill's own sockets don't pass through here: the egress proxy
   * holds them to the same list where it is on, and nothing does where it is off.
   *
   * A 4xx/5xx is a response the skill gets to inspect, not a refusal; only
   * a failure to *obtain* a response refuses.
   */
  async #httpRequest(args: unknown): Promise<Outcome> {
    const parsed = CTX_CONTRACT["http.request"].args.safeParse(args);
    if (!parsed.success) {
      return refused(
        "invalid_args",
        "http.request expects { method, url, headers?, body?, timeoutMs? }",
        null,
      );
    }
    const { method, url, headers, body, timeoutMs } = parsed.data;

    const destination = parseHttpUrl(url);
    if (destination.isErr()) {
      return match(destination.error)
        .with({ kind: "unparseable" }, () =>
          refused("invalid_args", "http.request could not parse the url", null),
        )
        .with({ kind: "not_http" }, ({ protocol }) =>
          refused(
            "invalid_args",
            `http.request supports http and https, got '${protocol}'`,
            protocol,
          ),
        )
        .exhaustive();
    }
    const { result, target, recorded } = await this.#http.send({
      method,
      url: destination.value,
      headers: headers ?? {},
      body: body ?? null,
      timeoutMs: this.#httpTimeoutMs(timeoutMs),
    });
    return result.match(
      (value) => ok({ value, target, recorded }),
      (refusal) => err({ ...refusal, target, recorded }),
    );
  }

  #logInfo(args: unknown): Outcome {
    const parsed = CTX_CONTRACT["log.info"].args.safeParse(args);
    if (!parsed.success) {
      return refused(
        "invalid_args",
        "log.info expects { message: string, fields?: Record<string, unknown> }",
        null,
      );
    }
    log.info(
      {
        // Skill-supplied fields go FIRST so the trusted host fields below
        // can't be spoofed (object-spread later wins). A skill calling
        // `ctx.log.info("hi", skillRunId="evil")` will have its `skillRunId`
        // overwritten by the real one.
        ...parsed.data.fields,
        skillRunId: this.#runId,
        skillName: this.#manifest.name,
      },
      parsed.data.message,
    );
    return served("log.info", null, null);
  }

  /**
   * Audit failures are logged (warn) but do NOT propagate. Trade-off: a DB
   * hiccup shouldn't break skill execution mid-flight, but the consequence
   * is that a successful `secrets.get` can return the secret value to
   * Python without a corresponding audit row landing in `skill_context_calls`.
   *
   * TODO(P3.3): when the design's threat model gets a formal review,
   * decide whether audit-failure should be fail-closed (refuse to return
   * the value) for sensitive methods like `secrets.get` while staying
   * fail-open for low-risk methods like `now()`.
   */
  async #audit(
    calledMethod: string,
    calledTarget: string | null,
    errorKind: string | null,
  ): Promise<void> {
    // The skill's own text: a method the contract has not, a path, a host.
    const masked = (text: string): string => this.#egressMask?.text(text) ?? text;
    const method = masked(calledMethod);
    const target = calledTarget === null ? null : masked(calledTarget);
    try {
      await this.#recordContextCall({
        runId: this.#runId,
        method,
        target,
        ok: errorKind === null,
        error: errorKind,
      });
    } catch (e) {
      log.warn({ err: loggableError(e), method }, "failed to record ctx audit row");
    }
  }
}
