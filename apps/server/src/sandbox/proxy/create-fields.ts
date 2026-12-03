/**
 * Value rules for the allowlisted fields of a container create that are not
 * resources (design/sandbox.md → Proxy Design → Create policy). Each check
 * names the first value it refuses.
 *
 * A task owns no networks or volumes, so every named-volume mount is
 * denied and only `default`, `bridge` and `none` networks are accepted
 * (design/sandbox.md → Slices, item 5 adds owned ones).
 */

import { err, ok, Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { CreateBody, CreateHostConfig, CreatePortBindings } from "./body-schemas.js";
import { denied, type ProxyRejection } from "./rejection.js";
import { checkSysboxEnv } from "./sysbox-env.js";
import type { TaskAnchor, TaskScope } from "./types.js";

/**
 * The capabilities a child starts with: Docker's default set without
 * `AUDIT_WRITE`, `MKNOD`, `NET_RAW`, `SETFCAP` and `SETPCAP`. The images
 * testcontainers starts use `CHOWN`, `SETUID` and `SETGID` to drop from root
 * to their own user (postgres) and `SYS_CHROOT` for sshd's privilege
 * separation (the port forwarder).
 */
const CHILD_CAPS = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "NET_BIND_SERVICE",
  "SETGID",
  "SETUID",
  "SYS_CHROOT",
] as const;

/**
 * A child may also add `IPC_LOCK`, which testcontainers' Vault module asks
 * for. Memory it locks is charged to the child's memory limit.
 */
const CAPS_UNDER_RUNC: ReadonlySet<string> = new Set([...CHILD_CAPS, "IPC_LOCK"]);
/**
 * `SYS_NICE` only under sysbox-runc, where it is namespaced. Under runc it is
 * the real capability, and `SCHED_FIFO` escapes the CFS quota.
 */
const CAPS_UNDER_SYSBOX: ReadonlySet<string> = new Set([...CAPS_UNDER_RUNC, "SYS_NICE"]);

/**
 * Every capability the daemon knows, without its `CAP_` prefix: containerd's
 * `cap.Known()`, which moby's `NormalizeLegacyCapabilities` checks names
 * against.
 */
const KNOWN_CAPS: ReadonlySet<string> = new Set([
  "CHOWN",
  "DAC_OVERRIDE",
  "DAC_READ_SEARCH",
  "FOWNER",
  "FSETID",
  "KILL",
  "SETGID",
  "SETUID",
  "SETPCAP",
  "LINUX_IMMUTABLE",
  "NET_BIND_SERVICE",
  "NET_BROADCAST",
  "NET_ADMIN",
  "NET_RAW",
  "IPC_LOCK",
  "IPC_OWNER",
  "SYS_MODULE",
  "SYS_RAWIO",
  "SYS_CHROOT",
  "SYS_PTRACE",
  "SYS_PACCT",
  "SYS_ADMIN",
  "SYS_BOOT",
  "SYS_NICE",
  "SYS_RESOURCE",
  "SYS_TIME",
  "SYS_TTY_CONFIG",
  "MKNOD",
  "LEASE",
  "AUDIT_WRITE",
  "AUDIT_CONTROL",
  "SETFCAP",
  "MAC_OVERRIDE",
  "MAC_ADMIN",
  "SYSLOG",
  "WAKE_ALARM",
  "BLOCK_SUSPEND",
  "AUDIT_READ",
  "PERFMON",
  "BPF",
  "CHECKPOINT_RESTORE",
]);

/** The forms that turn `no-new-privileges` on; any other, one that turns it off included, is denied. */
const SECURITY_OPTS: ReadonlySet<string> = new Set([
  "no-new-privileges",
  "no-new-privileges:true",
  "no-new-privileges=true",
]);
const RESTART_POLICIES: ReadonlySet<string> = new Set(["", "no", "on-failure"]);
const IPC_MODES: ReadonlySet<string> = new Set(["", "private", "none", "shareable"]);
const CGROUPNS_MODES: ReadonlySet<string> = new Set(["", "private"]);
const NETWORK_MODES: ReadonlySet<string> = new Set(["", "default", "bridge", "none"]);
const ENDPOINT_NETWORKS: ReadonlySet<string> = new Set(["default", "bridge", "none"]);
const ULIMITS: ReadonlySet<string> = new Set(["nofile", "nproc"]);
const MOUNT_TYPES: ReadonlySet<string> = new Set(["tmpfs"]);
const HOST_PORTS: ReadonlySet<string> = new Set(["", "0"]);

const COGMO_LABEL_PREFIX = "cogmo.";

/** Every rule on the create's config and `HostConfig` fields other than resources. */
export function checkCreateFields(
  body: CreateBody,
  scope: Pick<TaskScope, "runtime">,
): Result<void, ProxyRejection> {
  const host = body.HostConfig ?? {};
  return Result.combine([
    checkSysboxEnv(body.Env, "Env"),
    checkCapAdd(host.CapAdd, scope.runtime),
    checkCapDrop(host.CapDrop),
    memberOf("HostConfig.SecurityOpt", host.SecurityOpt ?? [], SECURITY_OPTS),
    memberOf("HostConfig.RestartPolicy.Name", [host.RestartPolicy?.Name], RESTART_POLICIES),
    memberOf("HostConfig.IpcMode", [host.IpcMode], IPC_MODES),
    memberOf("HostConfig.CgroupnsMode", [host.CgroupnsMode], CGROUPNS_MODES),
    memberOf("HostConfig.NetworkMode", [host.NetworkMode], NETWORK_MODES),
    memberOf(
      "NetworkingConfig.EndpointsConfig network",
      Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {}),
      ENDPOINT_NETWORKS,
    ),
    memberOf(
      "HostConfig.Ulimits Name",
      (host.Ulimits ?? []).map((u) => u.Name),
      ULIMITS,
    ),
    memberOf(
      "HostConfig.Mounts Type",
      (host.Mounts ?? []).map((m) => m.Type),
      MOUNT_TYPES,
    ),
    checkBinds(host.Binds),
    memberOf(
      "HostConfig.PortBindings HostPort",
      portBindingList(host.PortBindings).map((b) => b.HostPort),
      HOST_PORTS,
    ),
    (host.OomScoreAdj ?? 0) < 0
      ? err(denied(`HostConfig.OomScoreAdj ${host.OomScoreAdj}`))
      : ok(undefined),
  ]).map(() => undefined);
}

type LabelScope = Pick<TaskScope, "instanceId" | "taskId" | "parentDepth">;

/** The caller's labels without any `cogmo.` key, plus the Cogmo labels of a child of `anchor`. */
export function taskLabels(
  labels: Readonly<Record<string, string>> | null | undefined,
  scope: LabelScope,
  anchor: TaskAnchor,
): Record<string, string> {
  const own = Object.entries(labels ?? {}).filter(
    ([key]) => !key.toLowerCase().startsWith(COGMO_LABEL_PREFIX),
  );
  return { ...Object.fromEntries(own), ...cogmoLabels(scope, anchor) };
}

/** The labels Cogmo puts on a child of `anchor`, the mirror of its row's lineage. */
export function cogmoLabels(scope: LabelScope, anchor: TaskAnchor): Record<string, string> {
  return {
    "cogmo.managed": "true",
    "cogmo.instance": scope.instanceId,
    "cogmo.root_task": scope.taskId,
    "cogmo.parent": anchor.dockerId,
    "cogmo.depth": String(scope.parentDepth + 1),
  };
}

export function publishesPorts(bindings: CreateHostConfig["PortBindings"]): boolean {
  return portBindingList(bindings).length > 0;
}

/**
 * Every published port bound on `address` (`DaemonLookups.publishAddress`),
 * so it is not bound on the host's other interfaces.
 */
export function bindPublishedPorts(
  bindings: CreatePortBindings,
  address: string,
): CreatePortBindings {
  return Object.fromEntries(
    Object.entries(bindings).map(([port, list]) => [
      port,
      list?.map((binding) => ({ ...binding, HostIp: address })) ?? list,
    ]),
  );
}

interface ChildPrivileges {
  SecurityOpt: string[];
  CapDrop: string[];
  CapAdd: string[];
}

/**
 * The privilege fields a child is created with, in place of those it sent,
 * which `checkCreateFields` has passed: `no-new-privileges`, and the
 * capabilities the daemon would give the child with `CHILD_CAPS` as its
 * default set, written as a drop of `ALL` and that list. As moby's
 * `TweakCapabilities` computes it, a drop of `ALL` keeps only the adds, and
 * otherwise the drops come off the default set before the adds go on. The
 * child's own drops follow `ALL`, canonical, so the daemon still refuses one
 * its environment lacks; with `ALL` among the drops they change nothing else.
 */
export function childPrivileges(host: CreateHostConfig): ChildPrivileges {
  const drops = (host.CapDrop ?? []).map(capName).filter(R.isNonNullish);
  const dropped = new Set(drops);
  const kept = dropped.has("ALL") ? [] : CHILD_CAPS.filter((cap) => !dropped.has(cap));
  const adds = (host.CapAdd ?? []).map(capName).filter(R.isNonNullish);
  return {
    SecurityOpt: ["no-new-privileges"],
    CapDrop: [...new Set(["ALL", ...drops])],
    CapAdd: [...new Set([...kept, ...adds])],
  };
}

/**
 * A `CapAdd` or `CapDrop` entry as moby's `NormalizeLegacyCapabilities` reads
 * it: upper-cased, then `ALL`, or a known capability with or without its
 * `CAP_` prefix, returned without it. `null` for a name the daemon refuses
 * (empty, padded, `CAP_ALL`, unknown), and for one outside ASCII, where Go's
 * case mapping and JavaScript's differ.
 */
function capName(cap: string): string | null {
  if (!/^[A-Za-z_]+$/.test(cap)) return null;
  const upper = cap.toUpperCase();
  if (upper === "ALL") return upper;
  const name = upper.replace(/^CAP_/, "");
  return KNOWN_CAPS.has(name) ? name : null;
}

/** `ALL` is not in either set. */
function checkCapAdd(
  caps: ReadonlyArray<string> | null | undefined,
  runtime: TaskScope["runtime"],
): Result<void, ProxyRejection> {
  const allowed = match(runtime)
    .with("sysbox-runc", () => CAPS_UNDER_SYSBOX)
    .with("runc", () => CAPS_UNDER_RUNC)
    .exhaustive();
  const refused = (caps ?? []).find((cap) => !allowed.has(capName(cap) ?? ""));
  return refused === undefined
    ? ok(undefined)
    : err(denied(`HostConfig.CapAdd ${JSON.stringify(refused)} under ${runtime}`));
}

/**
 * Any known capability or `ALL`. A name the daemon refuses is denied, since
 * the rebuilt `CapDrop` would otherwise hide it from the daemon.
 */
function checkCapDrop(
  caps: ReadonlyArray<string> | null | undefined,
): Result<void, ProxyRejection> {
  const refused = (caps ?? []).find((cap) => capName(cap) === null);
  return refused === undefined
    ? ok(undefined)
    : err(denied(`HostConfig.CapDrop ${JSON.stringify(refused)}`));
}

/** A `Binds` entry mounts a host path or a named volume, and a task owns neither. */
function checkBinds(binds: ReadonlyArray<string> | null | undefined): Result<void, ProxyRejection> {
  const bind = (binds ?? [])[0];
  return bind === undefined
    ? ok(undefined)
    : err(denied(`HostConfig.Binds entry ${JSON.stringify(bind)}`));
}

function memberOf(
  field: string,
  values: ReadonlyArray<string | null | undefined>,
  allowed: ReadonlySet<string>,
): Result<void, ProxyRejection> {
  const refused = values.map((value) => value ?? "").find((value) => !allowed.has(value));
  return refused === undefined ? ok(undefined) : err(denied(`${field} ${JSON.stringify(refused)}`));
}

function portBindingList(bindings: CreateHostConfig["PortBindings"]) {
  return Object.values(bindings ?? {}).flatMap((list) => list ?? []);
}
