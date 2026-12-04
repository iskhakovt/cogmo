/**
 * A per-task cap on one kind of create (design/sandbox.md → Proxy Design →
 * Caps and cost): the task's counted rows, plus the creates of that kind
 * admitted on any of the task's sockets, a retiring one's included, and
 * not yet settled; an admission whose row the read returned counts once,
 * as the row. A create that finds the count at the cap first has the rows
 * reconciled against the daemon, so an object gone from the daemon with no
 * `DELETE` through the proxy, or a row whose insert committed after its
 * create was cut off, does not fill it until the reaper's next pass.
 *
 * The count and the admission are one synchronous step, so concurrent
 * creates on one socket cannot each land past the cap. What remains is a
 * create whose store read began before another's insert committed and
 * whose decision comes after that create settled: at most one past the cap
 * per such race, which is benign at single-user scale (store-pattern.md →
 * admission caps).
 */

import { err, type Result } from "neverthrow";
import type { CreateAdmission, CreateTracker } from "./in-flight-creates.js";
import { denied, type ProxyRejection } from "./rejection.js";

export interface CreateCap<Row extends { readonly dockerId: string }> {
  max: number;
  /** The `denied` message for a create past the cap. */
  denial: string;
  /**
   * The task's admitted creates of this kind: `admittedBeyond` counts every
   * socket's, and `admit` and `admitting` answer for this socket's.
   */
  creates: Pick<CreateTracker, "admittedBeyond" | "admit" | "admitting">;
  /** The counted rows whose objects the daemon still has; a row it no longer has stops counting. */
  reconcile(rows: ReadonlyArray<Row>): Promise<Result<ReadonlyArray<Row>, ProxyRejection>>;
}

/**
 * Admit a create if the task has room for one more, reconciling first when
 * it would not, named `name` from its admission (`CreateTracker.admit`).
 * Once the socket's teardown has begun, the answer is `unavailable` whether
 * or not there is room, as it is for any request.
 */
export async function admitWithinCap<Row extends { readonly dockerId: string }>(
  counted: ReadonlyArray<Row>,
  cap: CreateCap<Row>,
  name: string | null,
): Promise<Result<CreateAdmission, ProxyRejection>> {
  if (hasRoom(counted, cap)) return cap.creates.admit(name);
  const admitting = cap.creates.admitting();
  if (admitting.isErr()) return err(admitting.error);
  const reconciled = await cap.reconcile(counted);
  return reconciled.andThen((rows) =>
    hasRoom(rows, cap)
      ? cap.creates.admit(name)
      : cap.creates.admitting().andThen(() => err(denied(cap.denial))),
  );
}

function hasRoom<Row extends { readonly dockerId: string }>(
  rows: ReadonlyArray<Row>,
  cap: CreateCap<Row>,
): boolean {
  const counted = new Set(rows.map((row) => row.dockerId));
  return rows.length + cap.creates.admittedBeyond(counted) < cap.max;
}
