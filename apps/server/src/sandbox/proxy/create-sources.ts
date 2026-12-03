/**
 * The networks and volumes a container create names (design/sandbox.md →
 * Proxy Design → Create policy). These rules read the body only; the refs
 * they collect are checked against the task's rows by the create's plan.
 *
 * `HostConfig.NetworkMode` and each `NetworkingConfig.EndpointsConfig` key
 * is `default`, `bridge` or `none`, or a network ref the task must own;
 * `host` and `container:<id>` modes are denied. A volume is mounted by name
 * through a `Binds` entry `<name>:<path>[:<modes>]`, its modes only `rw`,
 * `ro` and `nocopy`, or a `Mounts` entry of type `volume`; a tmpfs mount
 * mounts nothing. Each mount keeps only its type's fields, a zero one of
 * another type's dropped and a non-zero one denied. A create mounts at most
 * 16 distinct volumes.
 */

import { err, ok, Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { z } from "zod";
import {
  type CheckedMount,
  type CreateBody,
  type CreateMount,
  MOUNT_FIELD_NAMES,
  MOUNT_SCHEMAS,
} from "./body-schemas.js";
import { describeIssues, isZero } from "./key-rules.js";
import { networkIdOf, type TaskNetwork } from "./network-ownership.js";
import { denied, malformed, notFound, type ProxyRejection } from "./rejection.js";

/** The networks every task may name; none of them is looked up. */
const BUILTIN_NETWORKS: ReadonlySet<string> = new Set(["default", "bridge", "none"]);

/** The names the daemon reads as its default network, `bridge`. */
const BRIDGE_NAMES: ReadonlySet<string> = new Set(["default", "bridge"]);

/**
 * The distinct volumes one create may mount. Each is locked and inspected
 * while the create holds a cap slot, which bounds that work.
 */
const MAX_VOLUME_SOURCES = 16;

/**
 * A volume name as the local driver accepts one (moby `volume/local`), so
 * it is safe in a lookup path. Anything else, a host path included, is no
 * volume of the task's.
 */
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]+$/;

const BIND_MODES: ReadonlySet<string> = new Set(["rw", "ro", "nocopy"]);

export interface CreateSources {
  /** The network refs the task must own, each once, as sent. */
  networks: ReadonlyArray<string>;
  /** The distinct volume names the create mounts. */
  volumes: ReadonlyArray<string>;
  /** `HostConfig.Mounts`, each entry with only its type's fields. */
  mounts: ReadonlyArray<CheckedMount> | null | undefined;
}

export function createSources(body: CreateBody): Result<CreateSources, ProxyRejection> {
  const host = body.HostConfig ?? {};
  const networks = Result.combine([
    networkMode(host.NetworkMode).map((ref) => (ref === null ? [] : [ref])),
    ...Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {}).map((key) =>
      networkRef(key).map((ref) => (ref === null ? [] : [ref])),
    ),
  ]);
  const binds = Result.combine((host.Binds ?? []).map(bindSource));
  const mounts = Result.combine((host.Mounts ?? []).map((mount, i) => checkMount(mount, i)));
  return Result.combine([networks, binds, mounts]).andThen(([refs, bound, checked]) => {
    const mounted = R.filter(
      checked.map(({ source }) => source),
      R.isNonNullish,
    );
    const volumes = R.unique([...bound, ...mounted]);
    if (volumes.length > MAX_VOLUME_SOURCES) {
      return err(denied(`a container create mounting more than ${MAX_VOLUME_SOURCES} volumes`));
    }
    return ok({
      networks: R.unique(refs.flat()),
      volumes,
      mounts:
        host.Mounts === null || host.Mounts === undefined
          ? host.Mounts
          : checked.map(({ mount }) => mount),
    });
  });
}

/**
 * `EndpointsConfig` with each key a looked-up network named rewritten to
 * its full id (`networks`, by ref as sent); `malformed` when two keys name
 * one network, `default`, `bridge` and the bridge's id all naming `bridge`.
 */
export function rewriteEndpoints<V>(
  endpoints: Readonly<Record<string, V>>,
  networks: ReadonlyMap<string, TaskNetwork>,
): Result<Record<string, V>, ProxyRejection> {
  const entries = Object.entries(endpoints).map(([key, value]) => {
    const network = networks.get(key);
    return {
      key: forwardedRef(network, key),
      network: networkNamed(key, network),
      value,
    };
  });
  const twice = Object.values(R.groupBy(entries, ({ network }) => network)).find(
    (group) => group.length > 1,
  );
  return twice === undefined
    ? ok(Object.fromEntries(entries.map(({ key, value }) => [key, value])))
    : err(
        malformed(
          `NetworkingConfig.EndpointsConfig names network ${twice[0]?.network} more than once`,
        ),
      );
}

/** The full id of a looked-up network, or `ref` as sent for a built-in one. */
export function forwardedRef(network: TaskNetwork | undefined, ref: string): string {
  return network === undefined ? ref : networkIdOf(network);
}

/** The network an `EndpointsConfig` key names, `bridge` for every name of the default network. */
function networkNamed(key: string, network: TaskNetwork | undefined): string {
  if (network === undefined) return BRIDGE_NAMES.has(key) ? "bridge" : key;
  return match(network)
    .with({ kind: "owned" }, ({ row }) => row.dockerId)
    .with({ kind: "bridge" }, () => "bridge")
    .exhaustive();
}

/** The ref `NetworkMode` names, `null` for none (the default) or a built-in network. */
function networkMode(mode: string | null | undefined): Result<string | null, ProxyRejection> {
  if (mode === null || mode === undefined || mode === "") return ok(null);
  if (mode === "host" || mode.startsWith("container:")) {
    return err(denied(`HostConfig.NetworkMode ${JSON.stringify(mode)}`));
  }
  return networkRef(mode);
}

/**
 * A network ref, or `null` for a built-in network. A ref with an empty,
 * `.` or `..` segment would move the lookup to another path, and one that
 * is not well-formed text cannot go into it; both are `not_found` before
 * any lookup.
 */
function networkRef(ref: string): Result<string | null, ProxyRejection> {
  if (BUILTIN_NETWORKS.has(ref)) return ok(null);
  if (!ref.isWellFormed()) return err(notFound(`network ${ref} not found`));
  const unclean = ref.split("/").some((s) => s === "" || s === "." || s === "..");
  return unclean ? err(notFound(`network ${ref} not found`)) : ok(ref);
}

/** The volume a `Binds` entry mounts. */
function bindSource(bind: string): Result<string, ProxyRejection> {
  const refused = (why: string) =>
    err(denied(`HostConfig.Binds entry ${JSON.stringify(bind)}: ${why}`));
  const [source, target, modes, ...rest] = bind.split(":");
  if (source === undefined || target === undefined || rest.length > 0) {
    return refused("not <volume>:<path>[:<modes>]");
  }
  if (!VOLUME_NAME.test(source)) return refused("a host path or not a volume name");
  const mode = modes?.split(",").find((m) => !BIND_MODES.has(m));
  return mode === undefined ? ok(source) : refused(`mode ${JSON.stringify(mode)}`);
}

/**
 * A mount with only its type's fields, each held to its shape, and the
 * volume it mounts. Another type's field is dropped when zero, in any form,
 * and denied otherwise.
 */
function checkMount(
  mount: CreateMount,
  index: number,
): Result<{ mount: CheckedMount; source: string | null }, ProxyRejection> {
  const path = `HostConfig.Mounts[${index}]`;
  const ownFields = (
    type: keyof typeof MOUNT_SCHEMAS,
  ): Result<Partial<CreateMount>, ProxyRejection> => {
    const allowed: ReadonlySet<string> = new Set(MOUNT_SCHEMAS[type].keyof().options);
    const refused = MOUNT_FIELD_NAMES.find(
      (field) => !allowed.has(field) && mount[field] !== undefined && !isZero(field, mount[field]),
    );
    if (refused !== undefined) return err(denied(`${path}.${refused} on a ${type} mount`));
    return ok(R.pickBy(mount, (_value, field) => allowed.has(field)));
  };
  return match(mount.Type)
    .with("tmpfs", (type) =>
      ownFields(type)
        .andThen((own) => shaped(MOUNT_SCHEMAS.tmpfs, own, path))
        .map((kept) => ({ mount: kept, source: null })),
    )
    .with("volume", (type) =>
      ownFields(type)
        .andThen((own) => shaped(MOUNT_SCHEMAS.volume, own, path))
        .andThen((kept) =>
          checkSubpath(kept.VolumeOptions?.Subpath, path)
            .andThen(() => volumeSource(kept.Source, path))
            .map((source) => ({ mount: kept, source })),
        ),
    )
    .otherwise((type) => err(denied(`HostConfig.Mounts Type ${JSON.stringify(type)}`)));
}

/** `fields` held to a mount type's shape; `malformed` naming the field otherwise. */
function shaped<S extends z.ZodType>(
  schema: S,
  fields: unknown,
  path: string,
): Result<z.output<S>, ProxyRejection> {
  const parsed = schema.safeParse(fields);
  return parsed.success
    ? ok(parsed.data)
    : err(malformed(`${path}: ${describeIssues(parsed.error)}`));
}

/** A volume mount's `Source`, which must name a volume: with none, the daemon would create one. */
function volumeSource(
  source: string | null | undefined,
  path: string,
): Result<string, ProxyRejection> {
  if (source === null || source === undefined || source === "") {
    return err(denied(`${path} of type volume with no Source`));
  }
  return VOLUME_NAME.test(source)
    ? ok(source)
    : err(denied(`${path}.Source ${JSON.stringify(source)}: not a volume name`));
}

/**
 * A volume mount's `Subpath`, which must stay inside the volume: relative,
 * with no `..` segment. The daemon checks it too; this holds whatever its
 * check misses.
 */
function checkSubpath(
  subpath: string | null | undefined,
  path: string,
): Result<void, ProxyRejection> {
  if (subpath === null || subpath === undefined || subpath === "") return ok(undefined);
  const outside = subpath.startsWith("/") || subpath.split("/").includes("..");
  return outside
    ? err(denied(`${path}.VolumeOptions.Subpath ${JSON.stringify(subpath)}: not inside the volume`))
    : ok(undefined);
}
