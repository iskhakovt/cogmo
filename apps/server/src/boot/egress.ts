/**
 * The skills egress proxy (design/skills-egress.md → Egress proxy): `ctx.http`'s way
 * out in every process that runs skills, and the listener `cogmo serve` runs.
 */

import { join } from "node:path";
import postgres from "postgres";
import { connectionTarget } from "../db/connection-name.js";
import { pinoNoticeHandler } from "../db/helpers.js";
import { env } from "../env.js";
import { MAX_EGRESS_SOCKET_DIR_BYTES } from "../sandbox/egress-sockets.js";
import { admitEgress } from "../skills/egress/admission.js";
import { createEgressAudit } from "../skills/egress/audit-store.js";
import { boundSecretValues } from "../skills/egress/bound-secret-values.js";
import { type EgressCaDeps, generateEgressCa } from "../skills/egress/ca.js";
import {
  EgressCalls,
  type EgressChildOptions,
  type EgressChildTiming,
  startEgressChild,
} from "../skills/egress/child-host.js";
import { createContainerEgress } from "../skills/egress/container-egress.js";
import type { EgressSubject } from "../skills/egress/credential.js";
import { IssuedSecrets } from "../skills/egress/issued-secrets.js";
import { egressSocketIn } from "../skills/egress/listen.js";
import {
  type EgressListener,
  type EgressListenerTiming,
  runEgressListener,
} from "../skills/egress/listener.js";
import { skillEgressLoader } from "../skills/egress/load-skill-egress.js";
import { EGRESS_PROBE_TIMEOUT_MS, probeEgressProxy } from "../skills/egress/probe.js";
import { EGRESS_REQUEST_CAP_BYTES } from "../skills/egress/proxy.js";
import { egressProxyLock } from "../skills/egress/proxy-lock.js";
import { createRunEgress, type RunEgress } from "../skills/egress/run-egress.js";
import { takeUpEgressCa } from "../skills/egress/take-up-egress-ca.js";
import type { SkillsRepo } from "../skills/skill-files.js";
import { describeError } from "../util/describe-error.js";
import { BootCheckError } from "./checks.js";
import type { CoreDeps } from "./stages.js";

const TIMING: EgressListenerTiming = {
  lockPollMs: 5_000,
  heartbeatMs: 30_000,
  minBackoffMs: 5_000,
  maxBackoffMs: 5 * 60_000,
};

/**
 * `stopMs` leaves the rest of a shutdown step (`SERVE_SHUTDOWN_BOUNDS`) to
 * giving the lock up. `callMs` is within `unauthenticatedMs`, so a refusal
 * still reaches its client.
 */
const CHILD_TIMING: EgressChildTiming = { startMs: 15_000, callMs: 5_000, stopMs: 2_000 };

const KIB = 1024;
const MIB = 1024 * KIB;

/** What a connection may cost (design/skills-egress.md → Egress proxy → Credential classes). */
const LIMITS: Pick<EgressChildOptions, "gate" | "tunnel"> = {
  gate: { connections: 100, connectionsPerCredential: 16, unauthenticatedMs: 10_000 },
  tunnel: {
    limits: {
      run: { responseBytes: EGRESS_REQUEST_CAP_BYTES + 64 * KIB, connectionMs: 130_000 },
      container_run: { responseBytes: 64 * MIB, connectionMs: 130_000 },
      populate: { responseBytes: 512 * MIB, connectionMs: 10 * 60_000 },
    },
    dnsTimeoutMs: 5_000,
    connectTimeoutMs: 10_000,
  },
};

/** Of the proxy's calls answered at once: a few for each connection it may hold. */
const MAX_CALLS = 400;

export interface SkillEgress {
  /** The runner's side. */
  run: RunEgress;
  /**
   * Runs the listener, for `cogmo serve` alone, publishing its state under the
   * process's `serve_instances` id; resolves nothing and never waits.
   */
  listen(serveInstanceId: string): EgressListener;
}

type EgressCore = Pick<
  CoreDeps,
  | "bootstrapLock"
  | "mcpStore"
  | "runInTx"
  | "secretsStore"
  | "serveStore"
  | "skillEgressKey"
  | "skillEgressStore"
  | "skillStore"
>;

/**
 * The proxy whose socket is in `dir`, or null where the deployment has none.
 * Throws on a directory that is not this user's alone, for the client's sake
 * as much as the listener's. `socketDir` is `SANDBOX_PROXY_SOCKET_DIR`, whose
 * files the sandbox's daemon can mount: container sessions' CA bundles are in it.
 */
export async function createSkillEgress(
  core: EgressCore,
  repo: SkillsRepo,
  dir: string | undefined,
  socketDir: string,
): Promise<SkillEgress | null> {
  if (dir === undefined) return null;
  const socketPath = await egressSocketIn(dir).catch((e: unknown) => {
    throw new BootCheckError(
      `COGMO_SKILLS_EGRESS_DIR has to be a directory only cogmo's user can enter (mode 0700). ` +
        `Underlying error: ${describeError(e)}`,
      { cause: e },
    );
  });
  const { runInTx, skillEgressStore: store, skillEgressKey: credentialKey } = core;
  const issued = new IssuedSecrets();
  return {
    run: createRunEgress({
      socketPath,
      credentialKey,
      issued,
      registerSessions: store,
      listenerId: async () =>
        (await runInTx((tx) => core.serveStore.getLiveListener(tx)))?.id ?? null,
      unavailableSecrets: (runId) => runInTx((tx) => store.listUnavailableSecrets(tx, runId)),
      containers: createContainerEgress({
        socketPath,
        credentialKey,
        store,
        bundle: {
          runInTx,
          secretsStore: core.secretsStore,
          dir: join(socketDir, "egress-ca"),
        },
      }),
    }),
    listen: (serveInstanceId) => {
      const loadPolicy = skillEgressLoader(repo);
      const calls = new EgressCalls(MAX_CALLS);
      const admit = (subject: EgressSubject) =>
        admitEgress(
          { runInTx, runs: core.skillStore, registerSessions: store, loadPolicy },
          subject,
        );
      const { url, connection } = connectionTarget(env.DATABASE_URL);
      return runEgressListener({
        // A client of its own, whose one connection lives as long as the lock.
        lock: egressProxyLock(() =>
          postgres(url, {
            connection,
            max: 1,
            idle_timeout: 0,
            max_lifetime: null,
            onnotice: pinoNoticeHandler,
          }),
        ),
        runInTx,
        serve: core.serveStore,
        instanceId: serveInstanceId,
        egress: store,
        takeUpCa: (holderTx) => takeUpEgressCa({ ...egressCaDeps(core), runInTx: holderTx }),
        start: (ca, signal) =>
          startEgressChild({
            ...LIMITS,
            calls,
            socketPath,
            ca,
            credentialKey,
            audit: createEgressAudit({ runInTx, store, issued, credentialKey }),
            admit,
            secrets: (subject, names) =>
              boundSecretValues(
                { runInTx, secretsStore: core.secretsStore, mcpStore: core.mcpStore, admit },
                subject,
                names,
              ),
            timing: CHILD_TIMING,
            signal,
          }),
        probe: (at) => probeEgressProxy(at, EGRESS_PROBE_TIMEOUT_MS),
        timing: TIMING,
      });
    },
  };
}

/**
 * Throws where a session's egress socket under `socketDir`, which is
 * `SANDBOX_PROXY_SOCKET_DIR`, would have no address, so that the boot says so
 * and not each session.
 */
export function assertEgressSocketsFit(socketDir: string): void {
  const bytes = Buffer.byteLength(socketDir);
  if (bytes <= MAX_EGRESS_SOCKET_DIR_BYTES) return;
  throw new BootCheckError(
    `SANDBOX_PROXY_SOCKET_DIR is ${bytes} bytes long. With COGMO_SKILLS_EGRESS_DIR set it may ` +
      `be at most ${MAX_EGRESS_SOCKET_DIR_BYTES}, for the skills sessions' sockets in it to have an address.`,
  );
}

/** What minting and rotating the proxy's CA needs. */
export function egressCaDeps(
  core: Pick<CoreDeps, "bootstrapLock" | "runInTx" | "skillEgressStore" | "secretsStore">,
): EgressCaDeps {
  return {
    bootstrapLock: core.bootstrapLock,
    runInTx: core.runInTx,
    store: core.skillEgressStore,
    secretsStore: core.secretsStore,
    generate: generateEgressCa,
  };
}
