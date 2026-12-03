/**
 * The plans for a task's network routes (design/sandbox.md → Proxy Design →
 * Route table, Networks and Lists): a create under the network policy and
 * the network cap, with the row its 201 gets; an inspect or removal of an
 * owned network, or of `bridge`, under its full id; and the list. Every
 * network object returned keeps only the task's own containers among its
 * `Containers`.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { admitWithinCap } from "./create-cap.js";
import { type CreatedObject, type CreateForward, createdById } from "./create-forward.js";
import type { Forward } from "./forward.js";
import type { CreateTracker } from "./in-flight-creates.js";
import { applyNetworkCreatePolicy } from "./network-create-policy.js";
import { type NetworkOwnershipLookups, networkIdOf, taskNetwork } from "./network-ownership.js";
import { type OwnershipLookups, ownedContainers } from "./ownership.js";
import { denied, type ProxyRejection, unavailable } from "./rejection.js";
import { withQuery } from "./request-path.js";
import type { NetworkRecord, NetworkRemovalCause, TaskNetworkRow, TaskScope } from "./types.js";

/** A task holds at most this many networks: its rows, plus its creates admitted and not yet counted as rows. */
const MAX_NETWORKS = 8;

/**
 * How long the daemon may take to answer a network removal, as a reaper's
 * daemon call may. One that passes it is answered `daemon_failed` and
 * writes nothing: the row stays `created`, over a network that may be gone,
 * for the next ownership inspect, the at-cap reconcile, the TTL pass or the
 * cascade.
 */
const NETWORK_REMOVE_DEADLINE_MS = 30_000;

/** The daemon's answers to a network removal that leave no network: removed, or already gone. */
const REMOVAL_CAUSES: ReadonlyMap<number, NetworkRemovalCause> = new Map([
  [204, "removed_by_task"],
  [404, "gone"],
]);

export interface NetworkContext extends OwnershipLookups, NetworkOwnershipLookups {
  scope: TaskScope;
  /** The request body, bounded. */
  readBody(): Promise<Result<Buffer, ProxyRejection>>;
  /**
   * The task's admitted network creates: `admittedBeyond` counts every
   * socket's, and `admit` and `admitting` answer for this socket's.
   */
  networkCreates: Pick<CreateTracker, "admittedBeyond" | "admit" | "admitting">;
  /** Insert a created network's row unless `cutOff` aborts first; a rejection once it failed or was cut off. */
  recordNetwork(network: NetworkRecord, cutOff: AbortSignal): Promise<Result<void, ProxyRejection>>;
  /** The rows whose network the daemon still has; one it no longer has moves to `gone`. */
  reconcileNetworks(
    networks: ReadonlyArray<TaskNetworkRow>,
  ): Promise<Result<ReadonlyArray<TaskNetworkRow>, ProxyRejection>>;
}

/**
 * A network create, under its policy and the network cap, with the row its
 * 201 gets: the task's live depth-0 row as parent, the task's lineage and TTL,
 * and the labels the policy injected. Once the socket's teardown has begun,
 * a create its checks refuse is `unavailable`, as one they pass is.
 */
export async function planNetworkCreate(
  versionPrefix: string,
  query: URLSearchParams,
  ctx: NetworkContext,
): Promise<Result<CreateForward<CreatedObject>, ProxyRejection>> {
  const planned = await planCreate(versionPrefix, query, ctx);
  return planned.orElse((rejection) =>
    ctx.networkCreates
      .admitting()
      .andThen(() => err<CreateForward<CreatedObject>, ProxyRejection>(rejection)),
  );
}

async function planCreate(
  versionPrefix: string,
  query: URLSearchParams,
  ctx: NetworkContext,
): Promise<Result<CreateForward<CreatedObject>, ProxyRejection>> {
  const { scope } = ctx;
  if (scope.anchor === null) return err(unavailable("the task container has no live row"));
  const anchor = scope.anchor;
  const body = await ctx.readBody();
  if (body.isErr()) return err(body.error);
  const policy = applyNetworkCreatePolicy(body.value, scope, anchor);
  if (policy.isErr()) return err(policy.error);
  const owned = await ownedContainers(ctx);
  if (owned.isErr()) return err(owned.error);
  const rows = await ctx.networkRows();
  if (rows.isErr()) return err(rows.error);
  const admitted = await admitWithinCap(
    rows.value,
    {
      max: MAX_NETWORKS,
      denial: `a network create past the task's ${MAX_NETWORKS} networks`,
      creates: ctx.networkCreates,
      reconcile: (networks) => ctx.reconcileNetworks(networks),
    },
    null,
  );
  return admitted.map((admission) => {
    const network: Omit<NetworkRecord, "dockerId"> = {
      parentId: owned.value.task.id,
      rootTaskId: scope.taskId,
      depth: scope.parentDepth + 1,
      labels: policy.value.labels,
      ttlExpiresAt: scope.ttlExpiresAt,
      instanceId: scope.instanceId,
    };
    return {
      path: withQuery(`${versionPrefix}/networks/create`, query),
      body: policy.value.body,
      created: createdById,
      record: ({ dockerId }, cutOff) => ctx.recordNetwork({ ...network, dockerId }, cutOff),
      admission,
    };
  });
}

/**
 * An inspect of an owned network or `bridge`, under its full id, its
 * `Containers` cut to the task's; or a removal of an owned network, under
 * its full id, whose row follows the daemon's answer. A removal of `bridge`
 * is denied.
 */
export async function planNetworkRoute(
  route: { ref: string; op: "inspect" | "remove"; versionPrefix: string },
  query: URLSearchParams,
  ctx: NetworkContext,
): Promise<Result<Forward, ProxyRejection>> {
  const network = await taskNetwork(ctx, route.ref);
  if (network.isErr()) return err(network.error);
  const path = withQuery(`${route.versionPrefix}/networks/${networkIdOf(network.value)}`, query);
  return match([route.op, network.value])
    .with(["inspect", P._], async () =>
      (await ownedContainerIds(ctx)).map(
        (containers): Forward => ({
          path,
          body: { kind: "piped" },
          response: { kind: "network_inspect", containers },
        }),
      ),
    )
    .with(["remove", { kind: "bridge" }], async () =>
      err<Forward, ProxyRejection>(denied("DELETE /networks/{id} on bridge")),
    )
    .with(["remove", { kind: "owned" }], async ([, { row }]) =>
      ok<Forward, ProxyRejection>({
        path,
        body: { kind: "none" },
        deadlineMs: NETWORK_REMOVE_DEADLINE_MS,
        response: {
          kind: "row_transition",
          settle: async (status) => {
            const cause = REMOVAL_CAUSES.get(status);
            if (cause !== undefined) await ctx.networkReaped(row, cause);
            return ok(undefined);
          },
        },
      }),
    )
    .exhaustive();
}

/** `GET /networks`, its answer cut to the task's networks and `bridge`. */
export async function planNetworkList(
  path: string,
  query: URLSearchParams,
  ctx: NetworkContext,
): Promise<Result<Forward, ProxyRejection>> {
  const rows = await ctx.networkRows();
  if (rows.isErr()) return err(rows.error);
  return (await ownedContainerIds(ctx)).map(
    (containers): Forward => ({
      path: withQuery(path, query),
      body: { kind: "piped" },
      response: {
        kind: "network_list",
        networks: new Set(rows.value.map((row) => row.dockerId)),
        containers,
      },
    }),
  );
}

async function ownedContainerIds(
  ctx: OwnershipLookups,
): Promise<Result<ReadonlySet<string>, ProxyRejection>> {
  return (await ownedContainers(ctx)).map(({ all }) => new Set(all.map((row) => row.dockerId)));
}
