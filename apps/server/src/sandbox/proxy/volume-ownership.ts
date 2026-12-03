/**
 * Volume ownership (design/sandbox.md → Proxy Design → Ownership). A task
 * owns a volume when it has a `created` row of the name for this instance,
 * read from the store on every request, and the volume's `cogmo.root_task`
 * and `cogmo.instance` labels, read by an inspect, name the row's task and
 * instance: a volume name can be reused, so the row alone does not decide.
 * A name the task does not own, another task's volume, Cogmo's or a missing
 * one, gets the daemon's 404 wording, and so does an inspect answered for
 * a volume of another name. An inspect 404 for a name the task has a row
 * of moves that row to `reaped` (`gone`). An unnamed create's volume whose
 * discard is pending is not owned, though its row may have committed: its
 * client got no row, and the discard may yet remove it. A request whose client has gone,
 * or whose task is torn down, by the time its row read returns sends no
 * inspect; one that goes while the inspect runs aborts it.
 *
 * The check runs under the name's lock, which its caller holds: the row it
 * reads and the `gone` it writes cannot interleave with a create, a `DELETE`
 * or a reap of the name.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { HeldNames } from "../volume-name-lock.js";
import { notFound, type ProxyRejection, unavailable } from "./rejection.js";
import { labelsName } from "./response-filters.js";
import type { RefLookups, TaskVolumeRow, VolumeRemovalCause } from "./types.js";

export interface VolumeOwnershipLookups {
  /** The task's `created` volume rows of this instance; `unavailable` when the store read failed. */
  volumeRows(): Promise<Result<ReadonlyArray<TaskVolumeRow>, ProxyRejection>>;
  refs: RefLookups;
  /** Move a task volume's row to `reaped`; a failed write is logged, not answered. */
  volumeReaped(row: TaskVolumeRow, cause: VolumeRemovalCause): Promise<void>;
  /** Aborts once the request's client has gone or the task is torn down. */
  requestSignal: AbortSignal;
  /** Whether `name` is an unnamed create's volume whose discard is pending, which the task does not own yet. */
  discardPending(name: string): boolean;
}

export interface OwnedVolume {
  row: TaskVolumeRow;
  /** The daemon's inspect of the volume. */
  inspect: Readonly<Record<string, unknown>>;
}

/** A volume request whose client has gone, or whose task is torn down, before it was sent. */
export function requestEnded(name: string | null): ProxyRejection {
  return unavailable(
    name === null
      ? "the volume create ended before it was sent"
      : `the request for volume ${name} ended before it was sent`,
  );
}

/** The daemon's 404 wording for a volume. */
function noSuchVolume(name: string): Extract<ProxyRejection, { kind: "not_found" }> {
  return notFound(`get ${name}: no such volume`);
}

/** The volume `name` names, when the task owns it; `held` must cover `name`. */
export async function ownedVolume(
  lookups: VolumeOwnershipLookups,
  args: { name: string; versionPrefix: string; held: HeldNames },
): Promise<Result<OwnedVolume, ProxyRejection>> {
  const rows = await lookups.volumeRows();
  if (rows.isErr()) return err(rows.error);
  return volumeAmong(lookups, rows.value, { ...args, signal: lookups.requestSignal });
}

/**
 * Whether the task owns every volume `names` names, from one read of the
 * rows and an inspect per name. Otherwise the answer is the first name it
 * does not own, or `ended` once `signal` aborts, which also cuts off an
 * inspect in flight. `held` must cover every name.
 */
export async function ownsVolumes(
  lookups: VolumeOwnershipLookups,
  args: {
    names: ReadonlyArray<string>;
    versionPrefix: string;
    held: HeldNames;
    signal: AbortSignal;
    ended: ProxyRejection;
  },
): Promise<Result<void, ProxyRejection>> {
  const { signal, ended } = args;
  const rows = await lookups.volumeRows();
  if (rows.isErr()) return err(rows.error);
  // Sequential: each inspect is bounded on its own, and the first refusal ends them.
  for (const name of args.names) {
    if (signal.aborted) return err(ended);
    const owned = await volumeAmong(lookups, rows.value, { ...args, name });
    if (owned.isErr()) return err(signal.aborted ? ended : owned.error);
  }
  return signal.aborted ? err(ended) : ok(undefined);
}

/**
 * `not_found` for the first of `names` the task neither has a `created`
 * row of nor is creating, with no inspect and no lock: a check before a
 * caller locks the names, so it locks only names of the task's rows and
 * of the task's volume creates in flight. `creating`, the names of the
 * task's volume creates admitted and not yet settled, is read before the
 * rows, so a create that commits its row and settles during the read is
 * seen by one of the two. The caller reads the rows again under the lock.
 */
export async function hasVolumeRows(
  lookups: Pick<VolumeOwnershipLookups, "volumeRows">,
  args: { names: ReadonlyArray<string>; creating: () => ReadonlySet<string> },
): Promise<Result<void, ProxyRejection>> {
  const creating = args.creating();
  const rows = await lookups.volumeRows();
  if (rows.isErr()) return err(rows.error);
  const rowless = args.names.find(
    (name) => !creating.has(name) && !rows.value.some((row) => row.dockerId === name),
  );
  return rowless === undefined ? ok(undefined) : err(noSuchVolume(rowless));
}

async function volumeAmong(
  lookups: VolumeOwnershipLookups,
  rows: ReadonlyArray<TaskVolumeRow>,
  args: { name: string; versionPrefix: string; held: HeldNames; signal: AbortSignal },
): Promise<Result<OwnedVolume, ProxyRejection>> {
  const { name } = args;
  if (!args.held.names.has(name)) throw new Error(`volume ${name} checked outside its lock`);
  const row = rows.find((r) => r.dockerId === name);
  if (row === undefined || lookups.discardPending(name)) return err(noSuchVolume(name));
  // Bound to `signal`: a request already ended sends no inspect, and so writes no `gone`.
  const inspected = await lookups.refs.inspectVolume(name, args.versionPrefix, args.signal);
  if (inspected.isErr()) return err(inspected.error);
  return match(inspected.value)
    .returnType<Promise<Result<OwnedVolume, ProxyRejection>>>()
    .with({ kind: "missing" }, async () => {
      await lookups.volumeReaped(row, "gone");
      return err(noSuchVolume(name));
    })
    .with({ kind: "misnamed" }, async () => err(noSuchVolume(name)))
    .with({ kind: "present" }, async ({ labels, inspect }) =>
      labelsName(labels, row) ? ok({ row, inspect }) : err(noSuchVolume(name)),
    )
    .exhaustive();
}
