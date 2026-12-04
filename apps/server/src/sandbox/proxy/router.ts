/**
 * The route table (design/sandbox.md → Proxy Design → Route table). Pure:
 * given a method and request target, it names the route and what its
 * checks need, or the rejection. The first matching row wins, and a path
 * no row matches is `denied`, so a route the daemon adds later stays
 * closed until it is listed.
 *
 * The patterns mirror the daemon's router (`daemon/server/router/*` in
 * moby): a `{name:.*}` there spans segments, so `(.+)` here does too. A
 * legacy link names a container `/parent/alias`, and an exec id or image
 * name may hold a `/`. A distribution lookup's name passes the
 * registry-host rule (`registry-host.ts`) here.
 *
 * A **request** route goes through `http.request`, its response streaming
 * back. A **stream** route, exec start or attach, may be upgraded to the
 * protocol its row names: an upgrade is raw-piped once its checks pass and
 * the daemon has switched, and a request without `Upgrade` goes through
 * `http.request` as any other route does, so a request pipelined after it
 * is classified on its own. A container, network or volume **create** is a
 * request whose daemon answer the proxy reads and records before it
 * answers, bound to neither the client nor the task's sockets. A **volume**
 * route is checked and sent under its name's lock.
 */

import { match } from "ts-pattern";
import { checkRegistryHost } from "./registry-host.js";
import { denied, type ProxyRejection } from "./rejection.js";
import { encodePath, parseTarget } from "./request-path.js";

/**
 * Whether a container route accepts the task's own depth-0 container.
 * Lifecycle routes and archive writes need a child: the task container's
 * lifecycle is Cogmo's, and its `/workspace` is a host bind.
 */
export type DepthRule = "any" | "child";

export interface ContainerTarget {
  /** The ref as sent: a full id, a unique id prefix or a name. */
  ref: string;
  versionPrefix: string;
  /** The route after the container id: `/json`, `/archive`, or `""` for a `DELETE`. */
  suffix: string;
  depth: DepthRule;
  /** The route class, `POST /containers/{id}/stop`, for a rejection message. */
  route: string;
}

export interface ExecTarget {
  /** The exec id as sent. */
  id: string;
  versionPrefix: string;
  /** `/start`, `/resize` or `/json`. */
  suffix: string;
}

/** What a create makes: a container, a network or a volume, each under its own policy and cap. */
export type CreateObject = "container" | "network" | "volume";

/**
 * `GET` or `DELETE /volumes/{name}` of a volume the task owns, checked and
 * sent under the name's lock.
 */
export interface VolumeRoute {
  name: string;
  op: "inspect" | "remove";
  versionPrefix: string;
}

export type RequestRoute =
  /** Forwarded without an ownership check: the meta routes, and the image routes until their policy lands. */
  | { kind: "plain"; path: string }
  | { kind: "container"; target: ContainerTarget }
  /** A child's `start`, whose row follows the daemon's answer. */
  | { kind: "child_start"; target: ContainerTarget }
  /** A child's `restart`, whose row follows the daemon's answer as a start's does. */
  | { kind: "child_restart"; target: ContainerTarget }
  /** A child's `DELETE`, whose row follows the daemon's answer. */
  | { kind: "child_remove"; target: ContainerTarget }
  /** A child's `stop` or `kill`, forwarded with only the query keys the daemon documents for it. */
  | { kind: "child_signal"; target: ContainerTarget; keys: ReadonlySet<string> }
  /** `POST /images/create`, under its query policy. */
  | { kind: "image_create"; versionPrefix: string }
  | { kind: "exec_create"; ref: string; versionPrefix: string }
  | { kind: "exec"; target: ExecTarget }
  | { kind: "container_list"; path: string }
  /** `GET /networks`, its response filtered to the task's networks and `bridge`. */
  | { kind: "network_list"; path: string }
  /** `GET` or `DELETE /networks/{id}` of a network the task owns, or `bridge`. */
  | { kind: "network"; ref: string; op: "inspect" | "remove"; versionPrefix: string }
  /** `GET /volumes`, its response filtered to the task's volumes. */
  | { kind: "volume_list"; path: string }
  | { kind: "events"; path: string }
  | {
      kind: "network_endpoint";
      network: string;
      op: "connect" | "disconnect";
      versionPrefix: string;
    };

export type StreamRoute =
  | { kind: "container"; target: ContainerTarget }
  | { kind: "exec"; target: ExecTarget };

/**
 * The `Upgrade` protocol a stream route's upgrade must name: Docker's raw
 * stream for exec start and `/attach`, a WebSocket for `/attach/ws`.
 */
export type UpgradeProtocol = "tcp" | "websocket";

export type Classified =
  | { kind: "reject"; rejection: ProxyRejection }
  | { kind: "request"; route: RequestRoute; query: URLSearchParams }
  | { kind: "stream"; route: StreamRoute; upgrade: UpgradeProtocol; query: URLSearchParams }
  | { kind: "volume"; route: VolumeRoute; query: URLSearchParams }
  /** `POST /containers/create`, `POST /networks/create` or `POST /volumes/create`. */
  | { kind: "create"; object: CreateObject; versionPrefix: string; query: URLSearchParams };

type Outcome =
  | { kind: "reject"; rejection: ProxyRejection }
  | { kind: "request"; route: RequestRoute }
  | { kind: "stream"; route: StreamRoute; upgrade: UpgradeProtocol }
  | { kind: "volume"; route: VolumeRoute }
  | { kind: "create"; object: CreateObject; versionPrefix: string };

interface Row {
  method: string;
  pattern: RegExp;
  outcome: (groups: ReadonlyArray<string>, versionPrefix: string, route: string) => Outcome;
}

const LIFECYCLE_ACTIONS = "pause|unpause|rename";

/** The query keys the daemon reads on a `stop` and on a `kill`; no other key is forwarded. */
const STOP_KEYS: ReadonlySet<string> = new Set(["t", "signal"]);
const KILL_KEYS: ReadonlySet<string> = new Set(["signal"]);

/** A row forwarded under its canonical path with no ownership check. */
function plainRow(method: string, pattern: RegExp): Row {
  return {
    method,
    pattern,
    outcome: (_, v, r) => request({ kind: "plain", path: canonical(v, r) }),
  };
}

/** A container route that accepts any owned container, the task's own included. */
function readRow(method: string, pattern: RegExp): Row {
  return {
    method,
    pattern,
    outcome: (g, v) => request({ kind: "container", target: container(method, "any", g, v) }),
  };
}

/** Rows in the daemon's own order within each method. */
const ROWS: ReadonlyArray<Row> = [
  // Meta
  plainRow("GET", /^\/_ping$/),
  plainRow("HEAD", /^\/_ping$/),
  plainRow("GET", /^\/version$/),
  plainRow("GET", /^\/info$/),
  {
    method: "GET",
    pattern: /^\/events$/,
    outcome: (_, v, r) => request({ kind: "events", path: canonical(v, r) }),
  },
  // Containers
  readRow("HEAD", /^\/containers\/(.+)\/(archive)$/),
  {
    method: "GET",
    pattern: /^\/containers\/json$/,
    outcome: (_, v, r) => request({ kind: "container_list", path: canonical(v, r) }),
  },
  readRow("GET", /^\/containers\/(.+)\/(export|changes|json|top|logs|stats|archive)$/),
  {
    method: "GET",
    pattern: /^\/containers\/(.+)\/(attach\/ws)$/,
    outcome: (g, v) =>
      stream({ kind: "container", target: container("GET", "any", g, v) }, "websocket"),
  },
  {
    method: "GET",
    pattern: /^\/exec\/(.+)\/(json)$/,
    outcome: (g, v) => request({ kind: "exec", target: exec(g, v) }),
  },
  {
    method: "POST",
    pattern: /^\/containers\/create$/,
    outcome: (_, v) => ({ kind: "create", object: "container", versionPrefix: v }),
  },
  {
    method: "POST",
    pattern: /^\/containers\/(.+)\/(start)$/,
    outcome: (g, v) => request({ kind: "child_start", target: container("POST", "child", g, v) }),
  },
  {
    method: "POST",
    pattern: /^\/containers\/(.+)\/(restart)$/,
    outcome: (g, v) => request({ kind: "child_restart", target: container("POST", "child", g, v) }),
  },
  {
    method: "POST",
    pattern: /^\/containers\/(.+)\/(stop)$/,
    outcome: (g, v) =>
      request({ kind: "child_signal", target: container("POST", "child", g, v), keys: STOP_KEYS }),
  },
  {
    method: "POST",
    pattern: /^\/containers\/(.+)\/(kill)$/,
    outcome: (g, v) =>
      request({ kind: "child_signal", target: container("POST", "child", g, v), keys: KILL_KEYS }),
  },
  {
    method: "POST",
    pattern: new RegExp(`^/containers/(.+)/(${LIFECYCLE_ACTIONS})$`),
    outcome: (g, v) => request({ kind: "container", target: container("POST", "child", g, v) }),
  },
  readRow("POST", /^\/containers\/(.+)\/(wait|resize)$/),
  {
    method: "POST",
    pattern: /^\/containers\/(.+)\/(attach)$/,
    outcome: (g, v) => stream({ kind: "container", target: container("POST", "any", g, v) }, "tcp"),
  },
  {
    method: "POST",
    pattern: /^\/containers\/(.+)\/exec$/,
    outcome: (g, v) => request({ kind: "exec_create", ref: nth(g, 0), versionPrefix: v }),
  },
  {
    method: "POST",
    pattern: /^\/exec\/(.+)\/(start)$/,
    outcome: (g, v) => stream({ kind: "exec", target: exec(g, v) }, "tcp"),
  },
  {
    method: "POST",
    pattern: /^\/exec\/(.+)\/(resize)$/,
    outcome: (g, v) => request({ kind: "exec", target: exec(g, v) }),
  },
  {
    method: "PUT",
    pattern: /^\/containers\/(.+)\/(archive)$/,
    outcome: (g, v) => request({ kind: "container", target: container("PUT", "child", g, v) }),
  },
  // The daemon's checkpoint router, registered ahead of the container
  // router, takes this path with single-segment `{name}` and `{checkpoint}`.
  {
    method: "DELETE",
    pattern: /^\/containers\/[^/]+\/checkpoints\/[^/]+$/,
    outcome: () => ({
      kind: "reject",
      rejection: denied("DELETE /containers/{id}/checkpoints/{checkpoint}"),
    }),
  },
  {
    method: "DELETE",
    pattern: /^\/containers\/(.+)$/,
    outcome: (g, v) =>
      request({ kind: "child_remove", target: container("DELETE", "child", g, v) }),
  },
  // Images
  plainRow("GET", /^\/images\/json$/),
  plainRow("GET", /^\/images\/(.+)\/(history|json)$/),
  {
    method: "POST",
    pattern: /^\/images\/create$/,
    outcome: (_, v) => request({ kind: "image_create", versionPrefix: v }),
  },
  {
    method: "GET",
    pattern: /^\/distribution\/(.+)\/json$/,
    outcome: (g, v, r) =>
      checkRegistryHost(nth(g, 0)).match(
        (): Outcome => request({ kind: "plain", path: canonical(v, r) }),
        (rejection): Outcome => ({ kind: "reject", rejection }),
      ),
  },
  // Networks
  {
    method: "GET",
    pattern: /^\/networks$/,
    outcome: (_, v, r) => request({ kind: "network_list", path: canonical(v, r) }),
  },
  networkRow("GET", "inspect"),
  {
    method: "POST",
    pattern: /^\/networks\/create$/,
    outcome: (_, v) => ({ kind: "create", object: "network", versionPrefix: v }),
  },
  networkEndpointRow("connect"),
  networkEndpointRow("disconnect"),
  networkRow("DELETE", "remove"),
  // Volumes
  {
    method: "GET",
    pattern: /^\/volumes$/,
    outcome: (_, v, r) => request({ kind: "volume_list", path: canonical(v, r) }),
  },
  volumeRow("GET", "inspect"),
  {
    method: "POST",
    pattern: /^\/volumes\/create$/,
    outcome: (_, v) => ({ kind: "create", object: "volume", versionPrefix: v }),
  },
  volumeRow("DELETE", "remove"),
];

/** Classify a request by the first row its method and canonical route match. */
export function classify(method: string, rawTarget: string): Classified {
  const parsed = parseTarget(rawTarget);
  if (parsed.isErr()) return { kind: "reject", rejection: parsed.error };
  const { versionPrefix, route, query } = parsed.value;
  const upper = method.toUpperCase();
  const row = ROWS.find((r) => r.method === upper && r.pattern.test(route));
  if (row === undefined) return { kind: "reject", rejection: denied(`${upper} ${route}`) };
  const groups = row.pattern.exec(route)?.slice(1) ?? [];
  return match(row.outcome(groups, versionPrefix, route))
    .with({ kind: "reject" }, (outcome) => outcome)
    .with({ kind: "request" }, ({ route: r }) => ({ kind: "request" as const, route: r, query }))
    .with({ kind: "stream" }, ({ route: r, upgrade }) => ({
      kind: "stream" as const,
      route: r,
      upgrade,
      query,
    }))
    .with({ kind: "volume" }, ({ route: r }) => ({ kind: "volume" as const, route: r, query }))
    .with({ kind: "create" }, ({ object, versionPrefix: v }) => ({
      kind: "create" as const,
      object,
      versionPrefix: v,
      query,
    }))
    .exhaustive();
}

function networkRow(method: string, op: "inspect" | "remove"): Row {
  return {
    method,
    pattern: /^\/networks\/(.+)$/,
    outcome: (g, versionPrefix) => request({ kind: "network", ref: nth(g, 0), op, versionPrefix }),
  };
}

function volumeRow(method: string, op: "inspect" | "remove"): Row {
  return {
    method,
    pattern: /^\/volumes\/(.+)$/,
    outcome: (g, versionPrefix) => ({
      kind: "volume",
      route: { name: nth(g, 0), op, versionPrefix },
    }),
  };
}

function networkEndpointRow(op: "connect" | "disconnect"): Row {
  return {
    method: "POST",
    pattern: new RegExp(`^/networks/(.+)/${op}$`),
    outcome: (g, versionPrefix) =>
      request({ kind: "network_endpoint", network: nth(g, 0), op, versionPrefix }),
  };
}

function canonical(versionPrefix: string, route: string): string {
  return `${versionPrefix}${encodePath(route)}`;
}

function container(
  method: string,
  depth: DepthRule,
  groups: ReadonlyArray<string>,
  versionPrefix: string,
): ContainerTarget {
  const action = groups[1];
  const suffix = action === undefined ? "" : `/${action}`;
  return {
    ref: nth(groups, 0),
    versionPrefix,
    suffix,
    depth,
    route: `${method} /containers/{id}${suffix}`,
  };
}

function exec(groups: ReadonlyArray<string>, versionPrefix: string): ExecTarget {
  return { id: nth(groups, 0), versionPrefix, suffix: `/${nth(groups, 1)}` };
}

/** A capture group the row's pattern always has. */
function nth(groups: ReadonlyArray<string>, index: number): string {
  const group = groups[index];
  if (group === undefined) throw new Error(`route pattern has no capture group ${index}`);
  return group;
}

function request(route: RequestRoute): Outcome {
  return { kind: "request", route };
}

function stream(route: StreamRoute, upgrade: UpgradeProtocol): Outcome {
  return { kind: "stream", route, upgrade };
}
