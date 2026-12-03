/**
 * The policy for `POST /networks/create` (design/sandbox.md → Proxy Design →
 * Network and volume policy). It builds a new body as the container create
 * policy does, under the same zero-value rule (`key-rules.ts`): `Name`,
 * `Driver`, `IPAM` and `Internal` as sent, the caller's labels without any
 * `cogmo.` key, and the Cogmo labels. Driver options and custom subnets
 * reach host interfaces and routes, so only the bridge driver and the
 * default `IPAM` pass. A `Name` that is a full network id is denied: the
 * daemon resolves a network ref by id and then by name, so such a network
 * could take the remove meant for the network with that id.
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

/** A daemon object's full id. */
const FULL_ID = /^[0-9a-f]{64}$/;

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
    FULL_ID.test(body.Name)
      ? err(denied(`Name ${JSON.stringify(body.Name)}, a full network id,`))
      : ok(undefined),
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
  const set = value ?? "";
  return allowed.has(set) ? ok(undefined) : err(denied(`${field} ${JSON.stringify(set)}`));
}
