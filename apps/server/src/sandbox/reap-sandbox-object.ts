import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { type DockerFacade, statusCodeOf } from "./docker-facade.js";
import type { SandboxStore } from "./store/index.js";
import { isStoreFailure } from "./store-failure.js";

const log = logger.child({ component: "sandbox" });

/**
 * How long a reaper pass (TTL, orphan, reconcile) waits for a busy volume
 * name before leaving it to a later pass. The cascade waits without a bound.
 */
export const REAPER_LOCK_WAIT_MS = 5_000;

/** How long each reaper call to the daemon on a network or volume may take. */
const REAPER_DAEMON_CALL_MS = 30_000;

export interface ReapSandboxObjectDeps {
  docker: DockerFacade;
  store: SandboxStore;
  runInTx: Transactor;
}

/**
 * Why a network or volume reap failed, leaving its row `created`: the daemon
 * refused a call, or did not answer within its bound (`statusCode`
 * undefined), or the store or its driver failed a read or the transition.
 */
export type ReapObjectError =
  | {
      kind: "daemon_failed";
      op: "list" | "inspect" | "remove";
      statusCode: number | undefined;
      error: unknown;
    }
  | { kind: "store_failed"; error: unknown };

/**
 * What a reap of a daemon object found by listing did: removed it (the
 * remove's 404 included), found it no longer there under its id or name
 * when it got to it (`gone`; any row moved to `gone`), or was refused
 * because the object is in use.
 */
export type DiscoveredReapOutcome = { kind: "removed" } | { kind: "gone" } | { kind: "in_use" };

/** What a remove of a daemon object did: removed it, its 404 included, or was refused as in use. */
export type RemoveOutcome = Exclude<DiscoveredReapOutcome, { kind: "gone" }>;

/**
 * A daemon object a listing found counts 1 once removed, and 0 when it was
 * gone by the time it was reaped, or the daemon refused it as in use, which
 * is logged with `inUseMsg`.
 */
export function countRemoved(outcome: DiscoveredReapOutcome, id: string, inUseMsg: string): 0 | 1 {
  return match(outcome)
    .returnType<0 | 1>()
    .with({ kind: "removed" }, () => 1)
    .with({ kind: "gone" }, () => 0)
    .with({ kind: "in_use" }, () => {
      log.info({ id }, inUseMsg);
      return 0;
    })
    .exhaustive();
}

/** A daemon call's failure, with the status the daemon answered, if any. */
export interface DaemonCallFailure {
  statusCode: number | undefined;
  error: unknown;
}

/** Run one reaper daemon call, cut off after `REAPER_DAEMON_CALL_MS`. */
export async function boundedDaemonCall<T>(
  call: (abortSignal: AbortSignal) => Promise<T>,
): Promise<Result<T, DaemonCallFailure>> {
  try {
    return ok(await call(AbortSignal.timeout(REAPER_DAEMON_CALL_MS)));
  } catch (error) {
    return err({ statusCode: statusCodeOf(error), error });
  }
}

/**
 * Run one transaction. A failure the store or its driver raised is a
 * `store_failed` value; anything else is a bug and is rethrown.
 */
export async function storeCall<T>(
  runInTx: Transactor,
  body: (tx: Transaction) => Promise<T>,
): Promise<Result<T, ReapObjectError>> {
  try {
    return ok(await runInTx(body));
  } catch (error) {
    if (!isStoreFailure(error)) throw error;
    return err({ kind: "store_failed", error });
  }
}

/** Log a reap that left its row `created`, for the next pass to retry. */
export function logReapError(e: ReapObjectError, id: string, msg: string): void {
  match(e)
    .with({ kind: "daemon_failed" }, ({ error, op, statusCode }) =>
      log.warn({ err: error, op, statusCode, id }, msg),
    )
    .with({ kind: "store_failed" }, ({ error }) => log.warn({ err: error, id }, msg))
    .exhaustive();
}
