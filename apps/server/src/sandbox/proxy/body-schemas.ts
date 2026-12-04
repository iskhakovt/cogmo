/**
 * The allowlist for `POST /containers/create`, `POST /containers/{id}/exec`,
 * `POST /networks/create`, `POST /networks/{id}/connect` and `/disconnect`,
 * and `POST /volumes/create` bodies, as Zod schemas (design/sandbox.md → Proxy Design →
 * Create policy, Exec policy, Network and volume policy, Route table). A
 * field listed here is read and kept; `key-rules.ts` drops or denies any
 * other. Value rules beyond the shape live in `create-fields.ts`,
 * `create-sources.ts`, `resources.ts` and `sysbox-env.ts`.
 *
 * Every field is nullable, as Go's decoder reads `null` as "not set", and
 * every number an integer in the safe range, as the daemon's are `int64`.
 */

import { z } from "zod";

function optional<T extends z.ZodType>(schema: T) {
  return schema.nullable().optional();
}

const Str = optional(z.string());
const Bool = optional(z.boolean());
const Int = optional(z.number().int());
const Strings = optional(z.array(z.string()));
/** A Go `struct{}`: the value of an `ExposedPorts` or `Volumes` entry. */
const EmptyStruct = z.strictObject({}).nullable();
/** Read, then dropped or overwritten from the scope, whatever it holds. */
const Replaced = z.unknown().optional();
const ConsoleSize = optional(
  z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
);

/**
 * A reference the proxy can put in a lookup path: a name, tag, digest or id
 * from the reference grammar's characters, with no empty, `.` or `..`
 * segment. The daemon rejects anything else it cannot parse.
 */
const ImageRef = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/, "not an image reference")
  .refine(
    (ref) => ref.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".."),
    "not an image reference",
  );

const Healthcheck = z.strictObject({
  Test: Strings,
  Interval: Int,
  Timeout: Int,
  StartPeriod: Int,
  StartInterval: Int,
  Retries: Int,
});

const Ulimit = z.strictObject({ Name: z.string(), Soft: Int, Hard: Int });

const RestartPolicy = z.strictObject({ Name: Str, MaximumRetryCount: Int });

const PortBinding = z.strictObject({ HostIp: Str, HostPort: Str });

const TmpfsOptions = z.strictObject({
  SizeBytes: Int,
  Mode: Int,
  Options: optional(z.array(z.array(z.string()))),
});

const VolumeOptions = z.strictObject({ NoCopy: Bool, Subpath: Str });

/**
 * A flat zero: `null`, `false`, `0`, `""`, `[]` or `{}`. Nested values are
 * not read, so a deep object costs nothing to reject.
 */
const ZeroValue = z.union([
  z.null(),
  z.literal(false),
  z.literal(0),
  z.literal(""),
  z.array(z.never()),
  z.strictObject({}),
]);

/**
 * A field only some mount types carry: its own shape, or zero in any form,
 * since a mount of another type may send it as zero, which
 * `create-sources.ts` drops. A mount of the field's own type is held to
 * the shape there (`MOUNT_SCHEMAS`).
 */
function mountTypeField<T extends z.ZodType>(schema: T) {
  return z.union([schema, ZeroValue]).optional();
}

/**
 * The fields of a tmpfs mount and of a volume mount; which of them a mount
 * of each type may set is decided in `create-sources.ts`.
 */
const Mount = z.strictObject({
  Type: z.string(),
  Source: mountTypeField(z.string()),
  Target: Str,
  ReadOnly: Bool,
  Consistency: mountTypeField(z.string()),
  TmpfsOptions: mountTypeField(TmpfsOptions),
  VolumeOptions: mountTypeField(VolumeOptions),
});

export type CreateMount = z.output<typeof Mount>;

/** The fields a mount of each type may set, with their shapes. */
export const MOUNT_SCHEMAS = {
  tmpfs: z.strictObject({
    Type: z.literal("tmpfs"),
    Target: Str,
    ReadOnly: Bool,
    Consistency: Str,
    TmpfsOptions: optional(TmpfsOptions),
  }),
  volume: z.strictObject({
    Type: z.literal("volume"),
    Source: Str,
    Target: Str,
    ReadOnly: Bool,
    VolumeOptions: optional(VolumeOptions),
  }),
};

/** A mount with only its type's fields, each of its shape. */
export type CheckedMount =
  | z.output<(typeof MOUNT_SCHEMAS)["tmpfs"]>
  | z.output<(typeof MOUNT_SCHEMAS)["volume"]>;

/** Every field a mount may carry, of any type. */
export const MOUNT_FIELD_NAMES: ReadonlyArray<keyof CreateMount> = Mount.keyof().options;

const EndpointSettings = z.strictObject({ Aliases: Strings });

const HostConfig = z.strictObject({
  Memory: Int,
  MemorySwap: Int,
  MemoryReservation: Int,
  MemorySwappiness: Int,
  PidsLimit: Int,
  NanoCpus: Int,
  CpuQuota: Int,
  CpuPeriod: Int,
  CpuShares: Int,
  CpusetCpus: Str,
  CpusetMems: Str,
  ShmSize: Int,
  OomScoreAdj: Int,
  Ulimits: optional(z.array(Ulimit)),
  CapAdd: Strings,
  CapDrop: Strings,
  GroupAdd: Strings,
  Init: Bool,
  ReadonlyRootfs: Bool,
  AutoRemove: Bool,
  ExtraHosts: Strings,
  Dns: Strings,
  DnsOptions: Strings,
  DnsSearch: Strings,
  ConsoleSize,
  SecurityOpt: Strings,
  RestartPolicy: optional(RestartPolicy),
  IpcMode: Str,
  CgroupnsMode: Str,
  NetworkMode: Str,
  PortBindings: optional(z.record(z.string(), optional(z.array(PortBinding)))),
  Tmpfs: optional(z.record(z.string(), z.string())),
  Mounts: optional(z.array(Mount)),
  Binds: Strings,
  Runtime: Replaced,
  CgroupParent: Replaced,
});

export type CreateHostConfig = z.output<typeof HostConfig>;
export type CreatePortBindings = NonNullable<CreateHostConfig["PortBindings"]>;

const NetworkingConfig = z.strictObject({
  EndpointsConfig: optional(z.record(z.string(), optional(EndpointSettings))),
});

export const CreateBodySchema = z.strictObject({
  Image: ImageRef,
  name: Replaced,
  platform: Replaced,
  Cmd: Strings,
  Entrypoint: Strings,
  WorkingDir: Str,
  User: Str,
  Hostname: Str,
  Domainname: Str,
  Env: Strings,
  Labels: optional(z.record(z.string(), z.string())),
  ExposedPorts: optional(z.record(z.string(), EmptyStruct)),
  Volumes: optional(z.record(z.string(), EmptyStruct)),
  Healthcheck: optional(Healthcheck),
  StopSignal: Str,
  StopTimeout: Int,
  Shell: Strings,
  Tty: Bool,
  OpenStdin: Bool,
  StdinOnce: Bool,
  AttachStdin: Bool,
  AttachStdout: Bool,
  AttachStderr: Bool,
  NetworkDisabled: Bool,
  HostConfig: optional(HostConfig),
  NetworkingConfig: optional(NetworkingConfig),
});

export type CreateBody = z.output<typeof CreateBodySchema>;

export const ExecBodySchema = z.strictObject({
  Cmd: z.array(z.string()).min(1),
  Env: Strings,
  WorkingDir: Str,
  User: Str,
  Tty: Bool,
  AttachStdin: Bool,
  AttachStdout: Bool,
  AttachStderr: Bool,
  DetachKeys: Str,
  ConsoleSize,
  /** Read only from the start body; CLIs before 29 also send it on the create. */
  Detach: Bool,
});

export type ExecBody = z.output<typeof ExecBodySchema>;

/** `Container` is resolved and rewritten to its full id; `Aliases` is the only endpoint setting. */
export const NetworkConnectBodySchema = z.strictObject({
  Container: z.string().min(1),
  EndpointConfig: optional(EndpointSettings),
});

export const NetworkDisconnectBodySchema = z.strictObject({
  Container: z.string().min(1),
  Force: Bool,
});

/**
 * `IPAM` is read so the policy can tell the default from a custom one; only
 * the default passes (`network-create-policy.ts`).
 */
const Ipam = z.strictObject({
  Driver: Str,
  Config: optional(z.array(z.unknown())),
  Options: optional(z.record(z.string(), z.string())),
});

/**
 * `CheckDuplicate`, which the daemon ignores from API 1.44 on, is read and
 * dropped. `EnableIPv4` and `EnableIPv6` are read so that an explicit
 * `false`, which disables the family where absence means the daemon's
 * default, reaches the daemon.
 */
export const NetworkCreateBodySchema = z.strictObject({
  Name: z.string().min(1),
  Driver: Str,
  IPAM: optional(Ipam),
  Internal: Bool,
  EnableIPv4: Bool,
  EnableIPv6: Bool,
  Labels: optional(z.record(z.string(), z.string())),
  CheckDuplicate: Replaced,
});

export type NetworkCreateBody = z.output<typeof NetworkCreateBodySchema>;

/**
 * `Name` and `Labels`, and `Driver`, which only the local driver passes
 * (`volume-create-policy.ts`). `DriverOpts` and `ClusterVolumeSpec` are not
 * listed, so either is dropped when zero and denied otherwise: the local
 * driver's `o=bind` is a host bind mount.
 */
export const VolumeCreateBodySchema = z.strictObject({
  Name: Str,
  Driver: Str,
  Labels: optional(z.record(z.string(), z.string())),
});

export type VolumeCreateBody = z.output<typeof VolumeCreateBodySchema>;
