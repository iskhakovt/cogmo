/**
 * The policy for `POST /volumes/create` (design/sandbox.md → Proxy Design →
 * Network and volume policy). It builds a new body as the container create
 * policy does, under the same zero-value rule (`key-rules.ts`): `Name` and
 * `Driver` as sent, the caller's labels without any `cogmo.` key, and the
 * Cogmo labels. Only the local driver passes, with no driver options. A
 * `Name` that starts with `cogmo-`, in any case, is Cogmo's own and
 * denied, and so is the skills deps cache's configured name, whatever its
 * prefix.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { type VolumeCreateBody, VolumeCreateBodySchema } from "./body-schemas.js";
import { cogmoLabels, taskLabels } from "./create-fields.js";
import { parseBody } from "./key-rules.js";
import { denied, type ProxyRejection } from "./rejection.js";
import type { TaskAnchor, TaskScope } from "./types.js";

const DRIVERS: ReadonlySet<string> = new Set(["", "local"]);

const COGMO_VOLUME_PREFIX = "cogmo-";

interface VolumePolicyOutcome {
  body: Buffer;
  /** The Cogmo labels injected, which the volume's row records. */
  labels: Record<string, string>;
  /** The volume's name, or `null` for a create the daemon names. */
  name: string | null;
}

export function applyVolumeCreatePolicy(
  raw: Buffer,
  scope: TaskScope,
  anchor: TaskAnchor,
  skillsDepsVolume: string,
): Result<VolumePolicyOutcome, ProxyRejection> {
  return parseBody(raw, VolumeCreateBodySchema)
    .andThen((body) => checkVolumeFields(body, skillsDepsVolume).map(() => body))
    .map((body) => ({
      body: Buffer.from(
        JSON.stringify({
          ...R.omit(body, ["Labels"]),
          Labels: taskLabels(body.Labels, scope, anchor),
        }),
        "utf8",
      ),
      labels: cogmoLabels(scope, anchor),
      name: body.Name === null || body.Name === undefined || body.Name === "" ? null : body.Name,
    }));
}

function checkVolumeFields(
  body: VolumeCreateBody,
  skillsDepsVolume: string,
): Result<void, ProxyRejection> {
  const name = body.Name ?? "";
  const driver = body.Driver ?? "";
  if (!DRIVERS.has(driver)) return err(denied(`Driver ${JSON.stringify(driver)}`));
  if (name.toLowerCase().startsWith(COGMO_VOLUME_PREFIX) || name === skillsDepsVolume) {
    return err(denied(`Name ${JSON.stringify(name)}, which Cogmo reserves,`));
  }
  return ok(undefined);
}
