/**
 * `DaemonLookups` and `RefLookups` over the host Docker socket: the image
 * inspect, the daemon's platform and the address published ports bind to,
 * which the create policy needs, the container and network inspects that
 * resolve a ref to its full id, and the volume inspect that ownership reads
 * a volume's labels from. Every failure is a value. A per-request lookup is
 * bound to the task's abort signal, so a teardown ends it with the task's
 * other daemon connections.
 */

import * as http from "node:http";
import { isIPv4 } from "node:net";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import { describeError } from "../../util/describe-error.js";
import { rootlessFromInfo } from "../runtime.js";
import { boundedSignal } from "./http-io.js";
import { malformed, notFound, type ProxyRejection, unavailable } from "./rejection.js";
import { encodePath } from "./request-path.js";
import type {
  DaemonLookups,
  HostPlatform,
  ImageFacts,
  LookupFailure,
  RefLookups,
  ResolveFailure,
  VolumeInspected,
} from "./types.js";

/** An image's config, labels included, is the task's own data: bound it. */
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

const ImageInspectSchema = z.object({
  Id: z.string().min(1),
  Config: z
    .object({ Env: z.array(z.string()).nullable().optional() })
    .nullable()
    .optional(),
});

/**
 * Where a rootless daemon publishes a port. RootlessKit listens in the
 * host's network namespace, where the `bridge` gateway is not an address,
 * so a start fails with `cannot assign requested address`; loopback keeps
 * the port off the host's other interfaces.
 */
const ROOTLESS_PUBLISH_ADDRESS = "127.0.0.1";

/**
 * How long a network ref's resolve may take before it is `unavailable`, as
 * the network cap's listing is bounded: a wedged daemon then holds a
 * network request for this long, not for ever.
 */
const NETWORK_RESOLVE_TIMEOUT_MS = 5_000;

const VersionSchema = z.object({ Os: z.string().min(1), Arch: z.string().min(1) });

const DaemonErrorSchema = z.object({ message: z.string() });

/**
 * How long a volume inspect may take: it runs under the volume name's lock
 * (design/sandbox.md → Volume name lock), which every holder bounds.
 */
const VOLUME_INSPECT_TIMEOUT_MS = 5_000;

const VolumeInspectSchema = z.looseObject({
  Name: z.string(),
  Labels: z.record(z.string(), z.string()).nullable().optional(),
});

/** An inspect's `Id`: a full id, safe to put in a forwarded path. */
const InspectIdSchema = z.object({ Id: z.string().regex(/^[0-9a-f]{64}$/) });

const NetworkInspectSchema = z.object({
  IPAM: z.object({
    Config: z
      .array(z.object({ Gateway: z.string().optional() }))
      .nullable()
      .optional(),
  }),
});

interface DaemonReply {
  status: number;
  body: { kind: "json"; value: unknown } | { kind: "not_json" };
}

export function daemonLookups(args: {
  socketPath: string;
  signal: AbortSignal;
  hostPlatform: (signal: AbortSignal) => Promise<Result<HostPlatform, LookupFailure>>;
  rootless: (signal: AbortSignal) => Promise<Result<boolean, LookupFailure>>;
}): DaemonLookups {
  const { socketPath, signal } = args;
  return {
    inspectImage: (ref) => inspectImage(socketPath, ref, signal),
    hostPlatform: () => args.hostPlatform(signal),
    publishAddress: async () => {
      const rootless = await args.rootless(signal);
      if (rootless.isErr()) return err(rootless.error);
      return rootless.value ? ok(ROOTLESS_PUBLISH_ADDRESS) : bridgeGateway(socketPath, signal);
    },
  };
}

export function refLookups(args: { socketPath: string; signal: AbortSignal }): RefLookups {
  const { socketPath, signal } = args;
  return {
    resolveContainer: (ref) =>
      resolveRef(socketPath, `/containers/${encodePath(ref)}/json`, signal, {
        missing: `No such container: ${ref}`,
        what: `the container inspect for ${ref}`,
      }),
    resolveNetwork: async (ref) => {
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new Error("the daemon did not answer the network inspect in time")),
        NETWORK_RESOLVE_TIMEOUT_MS,
      );
      try {
        return await resolveRef(
          socketPath,
          `/networks/${encodePath(ref)}`,
          AbortSignal.any([signal, deadline.signal]),
          { missing: `network ${ref} not found`, what: `the network inspect for ${ref}` },
        );
      } finally {
        clearTimeout(timer);
      }
    },
    inspectVolume: (name, versionPrefix, requestSignal) =>
      inspectVolume(
        socketPath,
        name,
        `${versionPrefix}/volumes/${encodePath(name)}`,
        AbortSignal.any([signal, requestSignal]),
      ),
  };
}

/** A caller waiting on a shared read. */
interface Waiter<T> {
  settle(loaded: Result<T, LookupFailure>): void;
  fail(cause: unknown): void;
}

export interface SharedRead<T> {
  read(signal: AbortSignal): Promise<Result<T, LookupFailure>>;
  /** How many callers wait on the read in flight. */
  waiting(): number;
}

/**
 * `load`, run once and shared: concurrent callers wait on the same read,
 * and a success is kept. A failure is dropped once it settles, so the next
 * call reads again. The read is not bound to any caller's signal, since
 * other callers wait on it. A caller whose signal aborts, the loader's own
 * start included, is answered `unavailable` and leaves the waiters at once,
 * so a read that never settles holds no aborted caller.
 */
export function sharedUntilFailure<T>(
  load: () => Promise<Result<T, LookupFailure>>,
): SharedRead<T> {
  let kept: Result<T, LookupFailure> | undefined;
  let inFlight: Set<Waiter<T>> | undefined;
  const begin = (waiters: Set<Waiter<T>>) => {
    Promise.try(load).then(
      (loaded) => {
        if (loaded.isOk()) kept = loaded;
        inFlight = undefined;
        for (const waiter of waiters) waiter.settle(loaded);
      },
      (cause: unknown) => {
        inFlight = undefined;
        for (const waiter of waiters) waiter.fail(cause);
      },
    );
  };
  return {
    read: (signal) => {
      if (kept !== undefined) return Promise.resolve(kept);
      const aborted = () => err(unavailable(`the daemon lookup: ${describeError(signal.reason)}`));
      if (signal.aborted) return Promise.resolve(aborted());
      return new Promise((resolve, reject) => {
        const starts = inFlight === undefined;
        inFlight ??= new Set();
        const waiters = inFlight;
        const onAbort = () => {
          waiters.delete(waiter);
          resolve(aborted());
        };
        const waiter: Waiter<T> = {
          settle: (loaded) => {
            signal.removeEventListener("abort", onAbort);
            resolve(loaded);
          },
          fail: (cause) => {
            signal.removeEventListener("abort", onAbort);
            reject(cause);
          },
        };
        waiters.add(waiter);
        signal.addEventListener("abort", onAbort, { once: true });
        if (starts) begin(waiters);
      });
    },
    waiting: () => inFlight?.size ?? 0,
  };
}

export async function fetchHostPlatform(
  socketPath: string,
  signal: AbortSignal,
): Promise<Result<HostPlatform, LookupFailure>> {
  const reply = await getJson(socketPath, "/version", signal);
  return reply.andThen((answer) => {
    const { status } = answer;
    const body = jsonOf(answer);
    const parsed = VersionSchema.safeParse(body);
    return status === 200 && parsed.success
      ? ok({ os: parsed.data.Os, arch: parsed.data.Arch })
      : err(unavailable(`GET /version answered ${answered(answer)}`));
  });
}

/** Whether the daemon runs rootless, from `name=rootless` among `GET /info`'s `SecurityOptions`. */
export async function fetchRootless(
  socketPath: string,
  signal: AbortSignal,
): Promise<Result<boolean, LookupFailure>> {
  const reply = await getJson(socketPath, "/info", signal);
  return reply.andThen((answer) =>
    match(answer)
      .returnType<Result<boolean, LookupFailure>>()
      .with({ status: 200, body: { kind: "json" } }, ({ body }) =>
        rootlessFromInfo(body.value).mapErr(({ message }) =>
          unavailable(`GET /info answered 200 with ${message}`),
        ),
      )
      .otherwise(() => err(unavailable(`GET /info answered ${answered(answer)}`))),
  );
}

/** `ref` has passed the create schema's reference check, so it is a safe path segment run. */
async function inspectImage(
  socketPath: string,
  ref: string,
  signal: AbortSignal,
): Promise<Result<ImageFacts, LookupFailure>> {
  const reply = await getJson(socketPath, `/images/${ref}/json`, signal);
  return reply.andThen((answer) => {
    const { status } = answer;
    const body = jsonOf(answer);
    if (status === 404) return err(notFound(`No such image: ${ref}`));
    if (status === 400) return err(malformed(`image ${ref}: ${daemonReason(body)}`));
    const parsed = ImageInspectSchema.safeParse(body);
    return status === 200 && parsed.success
      ? ok({ id: parsed.data.Id, env: parsed.data.Config?.Env ?? [] })
      : err(unavailable(`the image inspect for ${ref} answered ${answered(answer)}`));
  });
}

async function bridgeGateway(
  socketPath: string,
  signal: AbortSignal,
): Promise<Result<string, LookupFailure>> {
  const reply = await getJson(socketPath, "/networks/bridge", signal);
  return reply.andThen((answer) => {
    const { status } = answer;
    const body = jsonOf(answer);
    const parsed = NetworkInspectSchema.safeParse(body);
    const gateway = parsed.success
      ? (parsed.data.IPAM.Config ?? [])
          .map((c) => c.Gateway)
          .find((g) => g !== undefined && isIPv4(g))
      : undefined;
    return status === 200 && gateway !== undefined
      ? ok(gateway)
      : err(
          unavailable(`GET /networks/bridge answered ${answered(answer)} without an IPv4 gateway`),
        );
  });
}

/**
 * The full id an inspect resolves a ref to. A 404, or the 400 the daemon
 * gives an ambiguous id prefix, is `not_found` in the daemon's 404 wording:
 * a ref that does not name exactly one object is answered as a missing one.
 * The failure carries which status it was.
 */
async function resolveRef(
  socketPath: string,
  path: string,
  signal: AbortSignal,
  wording: { missing: string; what: string },
): Promise<Result<string, ResolveFailure>> {
  const reply = await getJson(socketPath, path, signal);
  return reply.andThen((answer): Result<string, ResolveFailure> => {
    const { status } = answer;
    if (status === 404 || status === 400) {
      return err({ ...notFound(wording.missing), daemonStatus: status });
    }
    const parsed = InspectIdSchema.safeParse(jsonOf(answer));
    return status === 200 && parsed.success
      ? ok(parsed.data.Id)
      : err(unavailable(`${wording.what} answered ${answered(answer)}`));
  });
}

/**
 * The inspect of volume `name`, cut off after `VOLUME_INSPECT_TIMEOUT_MS`
 * or by `signal`. A volume under another `Name` is `misnamed`.
 */
async function inspectVolume(
  socketPath: string,
  name: string,
  path: string,
  signal: AbortSignal,
): Promise<Result<VolumeInspected, Extract<ProxyRejection, { kind: "unavailable" }>>> {
  const bounded = boundedSignal(signal, VOLUME_INSPECT_TIMEOUT_MS);
  try {
    const reply = await getJson(socketPath, path, bounded.signal);
    return reply.andThen((answer) => {
      const { status } = answer;
      if (status === 404) return ok({ kind: "missing" as const });
      const parsed = VolumeInspectSchema.safeParse(jsonOf(answer));
      if (status !== 200 || !parsed.success) {
        return err(unavailable(`the volume inspect ${path} answered ${answered(answer)}`));
      }
      return parsed.data.Name === name
        ? ok({ kind: "present" as const, labels: parsed.data.Labels ?? {}, inspect: parsed.data })
        : ok({ kind: "misnamed" as const });
    });
  } finally {
    bounded.clear();
  }
}

function daemonReason(body: unknown): string {
  const parsed = DaemonErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.message : "the daemon refused it";
}

function getJson(
  socketPath: string,
  path: string,
  signal: AbortSignal,
): Promise<Result<DaemonReply, Extract<ProxyRejection, { kind: "unavailable" }>>> {
  return new Promise((resolve) => {
    const fail = (cause: unknown) =>
      resolve(err(unavailable(`GET ${path}: ${describeError(cause)}`)));
    const req = http.request({ socketPath, method: "GET", path, signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_REPLY_BYTES) {
          res.destroy();
          fail(`the reply exceeds ${MAX_REPLY_BYTES} bytes`);
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", fail);
      res.on("end", () => resolve(ok(parseReply(res.statusCode ?? 0, Buffer.concat(chunks)))));
    });
    req.on("error", fail);
    req.end();
  });
}

/**
 * The status with the body parsed, or `not_json`: a 404 still means the image
 * is missing whatever the body says.
 */
function parseReply(status: number, raw: Buffer): DaemonReply {
  try {
    return { status, body: { kind: "json", value: JSON.parse(raw.toString("utf8")) } };
  } catch {
    return { status, body: { kind: "not_json" } };
  }
}

/** The parsed body, or `undefined`, which every lookup's schema refuses. */
function jsonOf(reply: DaemonReply): unknown {
  return match(reply.body)
    .with({ kind: "json" }, ({ value }) => value)
    .with({ kind: "not_json" }, () => undefined)
    .exhaustive();
}

/**
 * `200`, or `200 with a body that is not JSON`, for an `unavailable` message.
 * The parse error is left out: V8's message quotes the body.
 */
function answered(reply: DaemonReply): string {
  return match(reply.body)
    .with({ kind: "json" }, () => String(reply.status))
    .with({ kind: "not_json" }, () => `${reply.status} with a body that is not JSON`)
    .exhaustive();
}
