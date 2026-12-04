/**
 * `POST /networks/{id}/connect` and `/disconnect` (design/sandbox.md → Proxy
 * Design → Route table, Networks). The network must be one the task owns or
 * the default `bridge` (`network-ownership.ts`), and is rewritten to its
 * full id; any other is `not_found`. The body's `Container` must be a
 * container the task owns, at any depth, and is rewritten to its full id; a
 * ref with an empty, `.` or `..` segment is `not_found` before any lookup.
 * A connect body may set `EndpointConfig.Aliases` only, a disconnect body
 * `Force`.
 */

import { err, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { NetworkConnectBodySchema, NetworkDisconnectBodySchema } from "./body-schemas.js";
import { parseBody } from "./key-rules.js";
import { type NetworkOwnershipLookups, networkIdOf, taskNetwork } from "./network-ownership.js";
import { checkBodyRef, type OwnershipLookups, ownedContainer } from "./ownership.js";
import type { ProxyRejection } from "./rejection.js";

export interface NetworkEndpoint {
  /** The network ref as sent. */
  network: string;
  op: "connect" | "disconnect";
  versionPrefix: string;
}

/** The path and body to forward in place of the request's. */
export async function applyNetworkEndpointPolicy(
  endpoint: NetworkEndpoint,
  raw: Buffer,
  lookups: OwnershipLookups & NetworkOwnershipLookups,
): Promise<Result<{ path: string; body: Buffer }, ProxyRejection>> {
  const route = `POST /networks/{id}/${endpoint.op}`;
  const body = parseEndpointBody(endpoint.op, raw).andThen((parsed) =>
    checkBodyRef(parsed.Container).map((ref) => ({ ...parsed, Container: ref })),
  );
  if (body.isErr()) return err(body.error);
  const network = await taskNetwork(lookups, endpoint.network);
  if (network.isErr()) return err(network.error);
  const container = await ownedContainer(lookups, {
    ref: body.value.Container,
    depth: "any",
    route,
  });
  return container.map((owned) => ({
    path: `${endpoint.versionPrefix}/networks/${networkIdOf(network.value)}/${endpoint.op}`,
    body: Buffer.from(JSON.stringify({ ...body.value, Container: owned.dockerId }), "utf8"),
  }));
}

function parseEndpointBody(
  op: NetworkEndpoint["op"],
  raw: Buffer,
): Result<{ Container: string }, ProxyRejection> {
  return match(op)
    .with("connect", () => parseBody(raw, NetworkConnectBodySchema))
    .with("disconnect", () => parseBody(raw, NetworkDisconnectBodySchema))
    .exhaustive();
}
