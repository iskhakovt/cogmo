import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import type { SandboxSession, SessionSpec } from "../../sandbox/index.js";
import { describeError } from "../../util/describe-error.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import { RUNTIME_PYTHON } from "../protocol.js";

/**
 * The network of a session with no supervisor (register's), and the egress
 * bridge it runs in one's place (design/skills.md → Egress proxy → Session
 * socket).
 */

const BRIDGE_ARGV = [RUNTIME_PYTHON, "-I", "-m", "cogmo_skills_runtime.bridge"] as const;

/** `READY` in the image's `bridge.py`. */
const READY_BYTE = 1;

/** The interpreter's start and a bind: well under a second on an idle host. */
const LISTEN_TIMEOUT_MS = 10_000;

/**
 * Behind the egress proxy, loopback and the session's socket; without it,
 * `unproxied`. Errs with why a session behind the proxy has no way out.
 */
export async function sessionNetwork(
  egress: ContainerEgress | undefined,
  unproxied: SessionSpec["network"],
): Promise<Result<Pick<SessionSpec, "network" | "egressSocket" | "env">, string>> {
  if (egress === undefined) return ok({ network: unproxied });
  return (await egress.session())
    .map(({ egressSocket, env }) => ({ network: "none" as const, egressSocket, env }))
    .mapErr((error) =>
      match(error)
        .with({ kind: "no_active_ca" }, () => "the egress proxy has no CA yet")
        .exhaustive(),
    );
}

/**
 * Run `use` with the bridge listening: it is the session's first exec, and
 * nothing else runs in the session until it listens. One that never does, or
 * that ends while `use` runs, fails the session as `unavailable`; the signal
 * `use` is given aborts then too. Without `egress`, there is no bridge.
 */
export async function withEgressBridge<T, E>(
  session: SandboxSession,
  opts: {
    egress: ContainerEgress | undefined;
    signal: AbortSignal | undefined;
    unavailable: (message: string) => E;
  },
  use: (signal: AbortSignal | undefined) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  const { egress, signal, unavailable } = opts;
  if (egress === undefined) return use(signal);
  const started = await startBridge(session, signal);
  if (started.isErr()) return err(unavailable(started.error));
  const bridge = started.value;
  try {
    const result = await use(signal ? AbortSignal.any([signal, bridge.ended]) : bridge.ended);
    // An abort of the caller's ends the bridge as well.
    return bridge.ended.aborted && !signal?.aborted
      ? err(unavailable("the session's egress bridge ended"))
      : result;
  } finally {
    await bridge.stop();
  }
}

interface Bridge {
  /** Aborts once the bridge no longer runs. */
  ended: AbortSignal;
  stop(): Promise<void>;
}

async function startBridge(
  session: SandboxSession,
  signal: AbortSignal | undefined,
): Promise<Result<Bridge, string>> {
  const exec = await ResultAsync.fromPromise(
    session.execStreaming(BRIDGE_ARGV, { workingDir: "/", ...(signal && { signal }) }),
    (e) => `the session's egress bridge did not start: ${describeError(e)}`,
  );
  if (exec.isErr()) return err(exec.error);
  const handle = exec.value;
  const ended = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listens = await new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), LISTEN_TIMEOUT_MS);
    // `exited` carries a stream's failure too.
    handle.stdout.on("error", () => undefined);
    handle.stderr.on("error", () => undefined);
    handle.stderr.resume();
    handle.stdout.on("data", (chunk: Buffer) => resolve(chunk[0] === READY_BYTE));
    void handle.exited.then(() => {
      ended.abort(new Error("the session's egress bridge ended"));
      resolve(false);
    });
  });
  clearTimeout(timer);
  // A failed teardown leaves the exec to its session's, which follows.
  const stop = () => handle.dispose().catch(() => undefined);
  if (listens) return ok({ ended: ended.signal, stop });
  await stop();
  return err("the session's egress bridge did not listen; an older skills image's never says so");
}
