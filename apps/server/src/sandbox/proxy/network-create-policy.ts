/**
 * The policy for `POST /networks/create` (design/sandbox.md → Proxy Design →
 * Network and volume policy). It builds a new body as the container create
 * policy does, under the same zero-value rule (`key-rules.ts`): `Name`,
 * `Driver`, `IPAM` and `Internal` as sent, the caller's labels without any
 * `cogmo.` key, and the Cogmo labels. `EnableIPv4` and `EnableIPv6` pass
 * only as `false`, which disables the family. Driver options and custom subnets
 * reach host interfaces and routes, so only the bridge driver and the
 * default `IPAM` pass. A `Name` that could be a network id or an id
 * prefix, lower-case hex of up to 64 characters, is denied: the daemon
 * resolves a network ref by full id, then by exact name, then by id
 * prefix, so such a network would shadow another's prefix, and once a
 * network is gone, its full id. Ids are lower-case and the prefix match is
 * case-sensitive, so an upper-case name shadows nothing.
 */

import { err, ok, Result } from "neverthrow";
import * as R from "remeda";
import { type NetworkCreateBody, NetworkCreateBodySchema } from "./body-schemas.js";
import { cogmoLabels, taskLabels } from "./create-fields.js";
import { parseBody } from "./key-rules.js";
import { denied, type ProxyRejection } from "./rejection.js";
import type { TaskAnchor, TaskScope } from "./types.js";

const DRIVERS: ReadonlySet<string> = new Set(["", "bridge"]);
const IPAM_DRIVERS: ReadonlySet<string> = new Set(["", "default"]);

/** A daemon object's id, or a prefix of one. */
const ID_OR_PREFIX = /^[0-9a-f]{1,64}$/;

interface NetworkPolicyOutcome {
  body: Buffer;
  /** The Cogmo labels injected, which the network's row records. */
  labels: Record<string, string>;
}

export function applyNetworkCreatePolicy(
  raw: Buffer,
  scope: TaskScope,
  anchor: TaskAnchor,
): Result<NetworkPolicyOutcome, ProxyRejection> {
  return parseBody(raw, NetworkCreateBodySchema)
    .andThen((body) => checkNetworkFields(body).map(() => body))
    .map((body) => ({
      body: Buffer.from(
        JSON.stringify({
          ...R.omit(body, ["Labels", "CheckDuplicate"]),
          Labels: taskLabels(body.Labels, scope, anchor),
        }),
        "utf8",
      ),
      labels: cogmoLabels(scope, anchor),
    }));
}

function checkNetworkFields(body: NetworkCreateBody): Result<void, ProxyRejection> {
  const ipam = body.IPAM ?? {};
  return Result.combine([
    ID_OR_PREFIX.test(body.Name)
      ? err(denied(`Name ${JSON.stringify(body.Name)}, which reads as a network id,`))
      : ok(undefined),
    body.EnableIPv4 === true ? err(denied("EnableIPv4")) : ok(undefined),
    body.EnableIPv6 === true ? err(denied("EnableIPv6")) : ok(undefined),
    oneOf("Driver", body.Driver, DRIVERS),
    oneOf("IPAM.Driver", ipam.Driver, IPAM_DRIVERS),
    (ipam.Config ?? []).length > 0 ? err(denied("a non-empty IPAM.Config")) : ok(undefined),
    Object.keys(ipam.Options ?? {}).length > 0
      ? err(denied("a non-empty IPAM.Options"))
      : ok(undefined),
  ]).map(() => undefined);
}

function oneOf(
  field: string,
  value: string | null | undefined,
  allowed: ReadonlySet<string>,
): Result<void, ProxyRejection> {
  const given = value ?? "";
  return allowed.has(given) ? ok(undefined) : err(denied(`${field} ${JSON.stringify(given)}`));
}
