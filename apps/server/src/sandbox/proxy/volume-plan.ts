/**
 * The plans for a task's volume routes (design/sandbox.md → Proxy Design →
 * Route table, Volumes and Lists): a create under the volume policy and the
 * volume cap, with the row its 201 gets; an inspect or removal of an owned
 * volume; and the list.
 *
 * A named create, an inspect and a removal run under the volume name's lock
 * (Network and volume state machine → Volume name lock), waiting at most 5
 * seconds for it, and leaving the queue once the client has gone or the
 * task is torn down. They send their request while they hold it: the lock
 * spans the create's cap read until its insert's store call settles, and
 * the removal's ownership check through its row's transition. A request
 * whose client has gone or whose task is torn down by the time it would
 * send sends nothing. An inspect is answered with the ownership check's own
 * inspect, so what the task reads is what was checked. A create with no
 * `Name`, which the daemon names fresh, takes no lock.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { HeldNames, VolumeNameLock } from "../volume-name-lock.js";
import { admitWithinCap } from "./create-cap.js";
import type { CreateForward } from "./create-forward.js";
import type { Forward } from "./forward.js";
import type { CreateAdmission, CreateTracker } from "./in-flight-creates.js";
import { type OwnershipLookups, ownedContainers } from "./ownership.js";
import { type ProxyRejection, unavailable } from "./rejection.js";
import { encodePath, withQuery } from "./request-path.js";
import { type CreatedVolume, createdVolume } from "./response-filters.js";
import type { VolumeRoute } from "./router.js";
import type { TaskScope, TaskVolumeRow, VolumeRecord, VolumeRemovalCause } from "./types.js";
import { applyVolumeCreatePolicy } from "./volume-create-policy.js";
import { ownedVolume, type VolumeOwnershipLookups } from "./volume-ownership.js";

/** A task holds at most this many volumes: its rows, plus its creates admitted and not yet counted as rows. */
const MAX_VOLUMES = 8;

const log = logger.child({ component: "sandbox.proxy" });

/** How long a request waits for a volume name's lock before it is `unavailable`. */
const LOCK_WAIT_MS = 5_000;

/** How long a forwarded volume `DELETE` may take, since it holds the name's lock. */
const REMOVE_TIMEOUT_MS = 30_000;

/** The daemon's answers to a volume removal that leave no volume: removed, or already gone. */
const REMOVAL_CAUSES: ReadonlyMap<number, VolumeRemovalCause> = new Map([
  [204, "removed_by_task"],
  [404, "gone"],
]);

/**
 * A created volume's record: `answer`, once its insert settles or the
 * create is cut off, whichever is first, and `settled`, once the store
 * call itself has, and an unnamed create's volume its client got no row
 * for has been discarded.
 */
export interface VolumeRecording {
  answer: Promise<Result<void, ProxyRejection>>;
  settled: Promise<void>;
}

/**
 * What a create whose client got no recorded row does with its volume: a
 * named create's is kept, and an unnamed create's, whose name its client
 * never learned, is discarded.
 */
export type VolumeDisposal = { kind: "keep" } | { kind: "discard" };

/** How a volume request ended once its checks passed: sent, or answered with the inspect it checked. */
export type VolumePlanned =
  | { kind: "sent" }
  | { kind: "inspected"; inspect: Readonly<Record<string, unknown>> };

export interface VolumeContext extends OwnershipLookups, VolumeOwnershipLookups {
  scope: TaskScope;
  /** The request body, bounded. */
  readBody(): Promise<Result<Buffer, ProxyRejection>>;
  /**
   * The task's admitted volume creates: `admittedBeyond` counts every
   * socket's, and `admit` and `admitting` answer for this socket's.
   */
  volumeCreates: Pick<CreateTracker, "admittedBeyond" | "admit" | "admitting">;
  volumeLock: VolumeNameLock;
  /** The skills deps cache's volume name, which no task may create. */
  skillsDepsVolume: string;
  /** Record a created volume, answered at the latest when `cutOff` aborts. */
  recordVolume(
    volume: VolumeRecord,
    answered: Readonly<Record<string, string>>,
    cutOff: AbortSignal,
    disposal: VolumeDisposal,
  ): VolumeRecording;
  /** Aborts once the request's client has gone or the task is torn down. */
  requestSignal: AbortSignal;
  /** Forward a checked request, cut off after `timeoutMs`; resolves once its exchange has ended. */
  send(plan: Forward, timeoutMs: number): Promise<void>;
  /** Forward an admitted volume create; resolves once it is answered. */
  sendCreate(plan: CreateForward<CreatedVolume>): Promise<void>;
}

/**
 * A volume create, under its policy and the volume cap, with the row its
 * 201 gets. Its admission, and a named create's lock from its cap read,
 * last until its record, and an unnamed create's discard, settle, past a
 * cut-off that answered the client first, so a late row cannot land past
 * the cap or under a name another request holds. A create naming a row
 * the task already has is exempt from the cap and counts zero, since the
 * daemon answers it with the existing volume. Once the socket's teardown
 * has begun, a create its checks refuse is `unavailable`, as one they pass
 * is.
 */
export async function planVolumeCreate(
  versionPrefix: string,
  query: URLSearchParams,
  ctx: VolumeContext,
): Promise<Result<VolumePlanned, ProxyRejection>> {
  const planned = await planCreate(versionPrefix, query, ctx);
  return planned.orElse((rejection) =>
    ctx.volumeCreates.admitting().andThen(() => err<VolumePlanned, ProxyRejection>(rejection)),
  );
}

async function planCreate(
  versionPrefix: string,
  query: URLSearchParams,
  ctx: VolumeContext,
): Promise<Result<VolumePlanned, ProxyRejection>> {
  const { scope } = ctx;
  if (scope.anchor === null) return err(unavailable("the task container has no live row"));
  const anchor = scope.anchor;
  const body = await ctx.readBody();
  if (body.isErr()) return err(body.error);
  const policy = applyVolumeCreatePolicy(body.value, scope, anchor, ctx.skillsDepsVolume);
  if (policy.isErr()) return err(policy.error);
  const owned = await ownedContainers(ctx);
  if (owned.isErr()) return err(owned.error);
  const volume: Omit<VolumeRecord, "dockerId"> = {
    parentId: owned.value.task.id,
    rootTaskId: scope.taskId,
    depth: scope.parentDepth + 1,
    labels: policy.value.labels,
    ttlExpiresAt: scope.ttlExpiresAt,
    instanceId: scope.instanceId,
  };
  const send = async (admission: CreateAdmission, name: string | null) => {
    const settles: Promise<void>[] = [];
    await admission.run(async () => {
      await ctx.sendCreate({
        path: withQuery(`${versionPrefix}/volumes/create`, query),
        body: policy.value.body,
        // A named create's 201 names the volume asked for, the one whose lock is held.
        created: (reply) => {
          const created = createdVolume(reply);
          if (created === null) return err("names no volume");
          if (name !== null && created.dockerId !== name) {
            log.warn(
              { asked: name, named: created.dockerId },
              "a volume create named another volume",
            );
            return err(`names another volume than ${name}`);
          }
          return ok(created);
        },
        record: (created, cutOff) => {
          const recording = ctx.recordVolume(
            { ...volume, dockerId: created.dockerId },
            created.labels,
            cutOff,
            name === null ? { kind: "discard" } : { kind: "keep" },
          );
          settles.push(recording.settled);
          return recording.answer;
        },
        admission,
      });
      await Promise.all(settles);
    });
    return ok<VolumePlanned, ProxyRejection>({ kind: "sent" });
  };
  const { name } = policy.value;
  if (name === null) {
    const admitted = await admitVolume(ctx, null);
    return admitted.isErr() ? err(admitted.error) : send(admitted.value, null);
  }
  return underLock(ctx, name, async () => {
    const admitted = await admitVolume(ctx, name);
    return admitted.isErr() ? err(admitted.error) : send(admitted.value, name);
  });
}

/**
 * Admit a volume create under the cap. A create naming one of the task's
 * rows is admitted whatever the count and named at once, so it counts zero.
 * The cap has no reconcile: a stale row frees its place once an inspect or
 * `DELETE` of its name moves it to `gone`, or the TTL pass or the cascade
 * reaps it.
 */
async function admitVolume(
  ctx: VolumeContext,
  name: string | null,
): Promise<Result<CreateAdmission, ProxyRejection>> {
  const rows = await ctx.volumeRows();
  if (rows.isErr()) return err(rows.error);
  if (ctx.requestSignal.aborted) return err(ended(name));
  if (name !== null && rows.value.some((row) => row.dockerId === name)) {
    return ctx.volumeCreates.admit().map((admission) => {
      admission.named(name);
      return admission;
    });
  }
  const admitted = await admitWithinCap(rows.value, {
    max: MAX_VOLUMES,
    denial: `a volume create past the task's ${MAX_VOLUMES} volumes`,
    creates: ctx.volumeCreates,
    reconcile: async (counted) => ok(counted),
  });
  // Named at once, as its 201 must name it: a container create of the task
  // mounting the name waits for its lock rather than refusing it unrowed.
  // It still counts under the cap until its row is among the rows read.
  return admitted.map((admission) => {
    if (name !== null) admission.named(name);
    return admission;
  });
}

/**
 * An inspect of an owned volume, answered with the inspect that checked it;
 * or a removal of one, keeping its query (compose sends `force=1`), whose
 * row follows the daemon's answer. Both hold the name's lock, a removal
 * until its row is written.
 */
export function planVolumeRoute(
  route: VolumeRoute,
  query: URLSearchParams,
  ctx: VolumeContext,
): Promise<Result<VolumePlanned, ProxyRejection>> {
  const { name, versionPrefix } = route;
  return underLock(ctx, name, async (held) => {
    const owned = await ownedVolume(ctx, { name, versionPrefix, held });
    if (owned.isErr()) return err(owned.error);
    const { row, inspect } = owned.value;
    return match(route.op)
      .returnType<Promise<Result<VolumePlanned, ProxyRejection>>>()
      .with("inspect", async () => ok({ kind: "inspected", inspect }))
      .with("remove", async () => {
        await ctx.send(
          removal(row, withQuery(`${versionPrefix}/volumes/${encodePath(name)}`, query), ctx),
          REMOVE_TIMEOUT_MS,
        );
        return ok({ kind: "sent" });
      })
      .exhaustive();
  });
}

/** `GET /volumes`, its answer cut to the task's volumes. */
export async function planVolumeList(
  path: string,
  query: URLSearchParams,
  ctx: Pick<VolumeContext, "volumeRows">,
): Promise<Result<Forward, ProxyRejection>> {
  const rows = await ctx.volumeRows();
  return rows.map(
    (volumes): Forward => ({
      path: withQuery(path, query),
      body: { kind: "piped" },
      response: { kind: "volume_list", volumes },
    }),
  );
}

function removal(
  row: TaskVolumeRow,
  path: string,
  ctx: Pick<VolumeContext, "volumeReaped">,
): Forward {
  return {
    path,
    body: { kind: "none" },
    response: {
      kind: "row_transition",
      settle: async (status) => {
        const cause = REMOVAL_CAUSES.get(status);
        if (cause !== undefined) await ctx.volumeReaped(row, cause);
        return ok(undefined);
      },
    },
  };
}

/** Run `fn` holding `name`, as `underNameLocks` does. */
function underLock<T>(
  ctx: Pick<VolumeContext, "volumeLock" | "requestSignal">,
  name: string,
  fn: (held: HeldNames) => Promise<Result<T, ProxyRejection>>,
): Promise<Result<T, ProxyRejection>> {
  return underNameLocks(ctx, [name], ended(name), fn);
}

/**
 * Run `fn` holding every name of `names`, waiting at most 5 seconds for
 * each; `unavailable` once 5 seconds pass with a name still held, and
 * `ended` once the request's client has gone or its task is torn down,
 * whether while it waits or by the time it holds the names, so nothing is
 * sent for it.
 */
export async function underNameLocks<T>(
  ctx: Pick<VolumeContext, "volumeLock" | "requestSignal">,
  names: ReadonlyArray<string>,
  ended: ProxyRejection,
  fn: (held: HeldNames) => Promise<Result<T, ProxyRejection>>,
): Promise<Result<T, ProxyRejection>> {
  const locked = await ctx.volumeLock.withNames(
    names,
    { waitMs: LOCK_WAIT_MS, within: null, signal: ctx.requestSignal },
    (held) =>
      ctx.requestSignal.aborted ? Promise.resolve(err<T, ProxyRejection>(ended)) : fn(held),
  );
  return locked.match(
    (result) => result,
    (failed) =>
      match(failed)
        .returnType<Result<T, ProxyRejection>>()
        .with({ kind: "timed_out" }, ({ name: busy }) =>
          err(unavailable(`the volume ${busy} is busy; retry`)),
        )
        .with({ kind: "aborted" }, () => err(ended))
        .exhaustive(),
  );
}

/** A request whose client has gone, or whose task is torn down, before it was sent. */
function ended(name: string | null): ProxyRejection {
  return unavailable(
    name === null
      ? "the volume create ended before it was sent"
      : `the request for volume ${name} ended before it was sent`,
  );
}
