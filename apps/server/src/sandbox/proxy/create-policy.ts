/**
 * The policy for `POST /containers/create` (design/sandbox.md → Proxy
 * Design → Create policy). It builds a new body rather than patching the
 * one it received: the allowlisted fields as sent, the Cogmo labels, the
 * scope's runtime and cgroup parent, the task's resource limits, the
 * inspected image id, the published ports bound to the daemon's publish
 * address, and the networks it names rewritten to the task's full ids.
 *
 * Every check on the body runs before any daemon lookup. The lookups go
 * through `DaemonLookups`, which the HTTP edge implements, and the network
 * refs are resolved against the task's rows (`network-ownership.ts`). The
 * volumes it mounts are checked by the create's plan, under their name
 * locks.
 */

import { err, ok, type Result, ResultAsync } from "neverthrow";
import * as R from "remeda";
import type { ResourceLimits } from "../types.js";
import { type CreateBody, CreateBodySchema, type CreateMount } from "./body-schemas.js";
import {
  bindPublishedPorts,
  checkCreateFields,
  cogmoLabels,
  publishesPorts,
  taskLabels,
} from "./create-fields.js";
import { createSources, rewriteEndpoints } from "./create-sources.js";
import { parseBody } from "./key-rules.js";
import {
  type NetworkOwnershipLookups,
  networkIdOf,
  type TaskNetwork,
  taskNetworksByRef,
} from "./network-ownership.js";
import { isHostPlatform } from "./platform.js";
import { denied, type ProxyRejection } from "./rejection.js";
import { effectiveLimits, limitResources, type ResourceFields } from "./resources.js";
import { checkSysboxEnv } from "./sysbox-env.js";
import type { DaemonLookups, ImageFacts, TaskAnchor, TaskScope } from "./types.js";

/**
 * The only create query keys the daemon reads. docker-modem also copies
 * every body option into the query (`Image=…&HostConfig=…`), and those are
 * dropped.
 */
const FORWARDED_QUERY_KEYS = ["name", "platform"] as const;

/** `HostConfig` fields the policy writes itself. */
const REPLACED_HOST_FIELDS = [
  "Memory",
  "MemorySwap",
  "PidsLimit",
  "NanoCpus",
  "CpuQuota",
  "CpuPeriod",
  "Runtime",
  "CgroupParent",
  "PortBindings",
  "NetworkMode",
  "Mounts",
] as const;

interface CreatePolicyOutcome {
  /** The query keys the daemon reads, when non-empty. */
  query: URLSearchParams;
  body: Buffer;
  /** The distinct volumes it mounts, which the task must own. */
  volumes: ReadonlyArray<string>;
  /** What the child's row records of the create. */
  child: {
    /** The image as the task named it, not the inspected id the daemon gets. */
    image: string;
    labels: Record<string, string>;
    resourceLimits: ResourceLimits;
  };
}

export function applyContainerCreatePolicy(
  request: { body: Buffer; query: URLSearchParams },
  task: { scope: TaskScope; anchor: TaskAnchor },
  lookups: DaemonLookups,
  networks: NetworkOwnershipLookups,
): ResultAsync<CreatePolicyOutcome, ProxyRejection> {
  const { scope, anchor } = task;
  const query = forwardedQuery(request.query);
  return parseBody(request.body, CreateBodySchema)
    .andThen((body) =>
      checkCreateFields(body, scope)
        .andThen(() => createSources(body))
        .andThen((sources) =>
          limitResources(body.HostConfig ?? {}, scope.resourceLimits).map((resources) => ({
            body,
            sources,
            resources,
          })),
        ),
    )
    .asyncAndThen(({ body, sources, resources }) =>
      new ResultAsync(checkPlatform(query.get("platform"), lookups))
        .andThen(() => new ResultAsync(lookups.inspectImage(body.Image)))
        .andThen((image) => checkSysboxEnv(image.env, "the image's Config.Env").map(() => image))
        .andThen((image) =>
          new ResultAsync(taskNetworksByRef(networks, sources.networks)).andThen((named) =>
            rewriteNetworks(body, named).map((rewritten) => ({ image, rewritten })),
          ),
        )
        .andThen(({ image, rewritten }) =>
          new ResultAsync(publishAddressFor(body, lookups)).map((address) => ({
            rebuilt: rebuild(body, {
              image,
              resources,
              address,
              scope,
              anchor,
              networks: rewritten,
              mounts: sources.mounts,
            }),
            volumes: sources.volumes,
            child: {
              image: body.Image,
              labels: cogmoLabels(scope, anchor),
              resourceLimits: effectiveLimits(resources),
            },
          })),
        ),
    )
    .map(({ rebuilt, volumes, child }) => ({
      query,
      body: Buffer.from(JSON.stringify(rebuilt), "utf8"),
      volumes,
      child,
    }));
}

function forwardedQuery(query: URLSearchParams): URLSearchParams {
  return new URLSearchParams(
    FORWARDED_QUERY_KEYS.flatMap((key) => {
      const value = query.get(key);
      return value === null || value === "" ? [] : [[key, value]];
    }),
  );
}

async function checkPlatform(
  platform: string | null,
  lookups: DaemonLookups,
): Promise<Result<void, ProxyRejection>> {
  if (platform === null) return ok(undefined);
  const host = await lookups.hostPlatform();
  return host.andThen((self) =>
    isHostPlatform(platform, self)
      ? ok(undefined)
      : err(
          denied(
            `platform ${JSON.stringify(platform)} other than the daemon's ${self.os}/${self.arch}`,
          ),
        ),
  );
}

/**
 * Asked on every create that publishes a port. A rootful daemon's gateway is
 * read each time, not cached: a daemon restart with another `bip` moves it
 * while this process runs.
 */
async function publishAddressFor(
  body: CreateBody,
  lookups: DaemonLookups,
): Promise<Result<string | null, ProxyRejection>> {
  return publishesPorts(body.HostConfig?.PortBindings) ? lookups.publishAddress() : ok(null);
}

/** The networks a create names, each of the task's rewritten to its full id. */
interface RewrittenNetworks {
  networkMode: string | null | undefined;
  networkingConfig: CreateBody["NetworkingConfig"];
}

function rewriteNetworks(
  body: CreateBody,
  named: ReadonlyMap<string, TaskNetwork>,
): Result<RewrittenNetworks, ProxyRejection> {
  const mode = body.HostConfig?.NetworkMode;
  const networking = body.NetworkingConfig;
  const endpoints = networking?.EndpointsConfig;
  const rewritten =
    endpoints === null || endpoints === undefined
      ? ok(endpoints)
      : rewriteEndpoints(endpoints, named);
  return rewritten.map((EndpointsConfig) => ({
    networkMode: mode === null || mode === undefined ? mode : idOf(named.get(mode), mode),
    networkingConfig:
      networking === null || networking === undefined
        ? networking
        : { ...networking, EndpointsConfig },
  }));
}

/** The full id of a looked-up network, or `ref` as sent for a built-in one. */
function idOf(network: TaskNetwork | undefined, ref: string): string {
  return network === undefined ? ref : networkIdOf(network);
}

function rebuild(
  body: CreateBody,
  parts: {
    image: ImageFacts;
    resources: ResourceFields;
    address: string | null;
    scope: TaskScope;
    anchor: TaskAnchor;
    networks: RewrittenNetworks;
    mounts: ReadonlyArray<CreateMount> | null | undefined;
  },
): Record<string, unknown> {
  const { image, resources, address, scope, anchor, networks, mounts } = parts;
  const config = R.omit(body, ["name", "platform", "Image", "Labels", "HostConfig"]);
  const host = body.HostConfig ?? {};
  const bindings = host.PortBindings;
  return {
    ...config,
    ...(networks.networkingConfig !== undefined && {
      NetworkingConfig: networks.networkingConfig,
    }),
    Image: image.id,
    Labels: taskLabels(body.Labels, scope, anchor),
    HostConfig: {
      ...R.omit(host, REPLACED_HOST_FIELDS),
      ...(networks.networkMode !== undefined && { NetworkMode: networks.networkMode }),
      ...(mounts !== undefined && { Mounts: mounts }),
      ...(bindings !== undefined && {
        PortBindings:
          bindings === null || address === null ? bindings : bindPublishedPorts(bindings, address),
      }),
      Runtime: scope.runtime,
      CgroupParent: scope.cgroupParent,
      ...resources,
    },
  };
}
