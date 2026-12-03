import { ok, Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { type DockerFacade, statusCodeOf } from "./docker-facade.js";
import type { StoreFailed, TaskNetworkRow } from "./proxy/index.js";
import type { SandboxStore } from "./store/index.js";
import { storeTx } from "./store-failure.js";

const log = logger.child({ component: "sandbox" });

/**
 * How long the listing may take before every row counts. The reconcile runs
 * before the create's deadline starts, so a wedged daemon holds a create at
 * the cap for this long, not for ever.
 */
const LIST_TIMEOUT_MS = 5_000;

/**
 * The listing as the reconcile reads it: each entry a network with a full
 * id. A reply of any other shape cannot say which rows are gone, so it
 * counts as a failed listing.
 */
const ListingSchema = z.array(z.looseObject({ Id: z.string().regex(/^[0-9a-f]{64}$/) }));

interface ReconcileTaskNetworksDeps {
  store: SandboxStore;
  runInTx: Transactor;
  docker: DockerFacade;
}

/**
 * The counted rows whose network the daemon still has, for a network create
 * that finds the count at 8 (design/sandbox.md → Proxy Design → Caps and
 * cost). The networks are listed by the rows' ids; since the daemon's `id`
 * filter matches prefixes, a row counts only when a listed network has its
 * exact id. A row with none moves to `gone`: a row whose insert committed
 * after its create was cut off, over a network already removed, or one
 * removed out of band. A listing that fails, takes over 5 seconds, is cut
 * off by `signal`, the task's, or is not a list of networks with full ids,
 * counts every row.
 */
export async function reconcileTaskNetworks(
  deps: ReconcileTaskNetworksDeps,
  args: { networks: ReadonlyArray<TaskNetworkRow>; signal: AbortSignal },
): Promise<Result<ReadonlyArray<TaskNetworkRow>, StoreFailed>> {
  const { networks, signal } = args;
  const listed = await ResultAsync.fromPromise(
    deps.docker.listNetworks({
      filters: { id: networks.map((network) => network.dockerId) },
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]),
    }),
    (cause) => cause,
  );
  if (listed.isErr()) {
    log.warn(
      { err: listed.error, statusCode: statusCodeOf(listed.error) },
      "network reconcile listing failed; counting every row",
    );
    return ok(networks);
  }
  const parsed = ListingSchema.safeParse(listed.value);
  if (!parsed.success) {
    log.warn(
      { err: parsed.error },
      "network reconcile listing is not a list of networks; counting every row",
    );
    return ok(networks);
  }
  const onDaemon = new Set(parsed.data.map((network) => network.Id));
  const verdicts = await Promise.all(
    networks.map(async (network): Promise<Result<TaskNetworkRow[], StoreFailed>> => {
      if (onDaemon.has(network.dockerId)) return ok([network]);
      const reaped = await storeTx(
        deps.runInTx,
        (tx) => deps.store.transitionNetworkStatus(tx, { id: network.id, reason: "gone" }),
        (cause): StoreFailed => ({ kind: "store_failed", cause }),
      );
      return reaped.map((transition) => {
        match(transition)
          .with({ kind: "transitioned" }, () =>
            log.info({ dockerId: network.dockerId }, "network missing from the daemon; row gone"),
          )
          // Another path reaped the row first; either way it no longer counts.
          .with({ kind: "stale" }, () => undefined)
          .exhaustive();
        return [];
      });
    }),
  );
  return Result.combine(verdicts).map((kept) => kept.flat());
}
