/**
 * The skills egress proxy (design/skills.md → Egress proxy): `ctx.http`'s way
 * out in every process that runs skills, and the listener `cogmo serve` runs.
 */

import postgres from "postgres";
import { connectionTarget } from "../db/connection-name.js";
import { pinoNoticeHandler } from "../db/helpers.js";
import { env } from "../env.js";
import { admitEgress } from "../skills/egress/admission.js";
import { createEgressAudit } from "../skills/egress/audit-store.js";
import { type EgressCaDeps, generateEgressCa } from "../skills/egress/ca.js";
import { IssuedSecrets } from "../skills/egress/issued-secrets.js";
import { egressSocketIn } from "../skills/egress/listen.js";
import {
  type EgressListener,
  type EgressListenerTiming,
  runEgressListener,
} from "../skills/egress/listener.js";
import { skillAllowLoader } from "../skills/egress/load-skill-allow.js";
import { EGRESS_PROBE_TIMEOUT_MS, probeEgressProxy } from "../skills/egress/probe.js";
import {
  EGRESS_REQUEST_CAP_BYTES,
  type EgressProxyOptions,
  startEgressProxy,
} from "../skills/egress/proxy.js";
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

/** What a connection may cost (design/skills.md → Egress proxy → Credential classes). */
const LIMITS: Pick<EgressProxyOptions, "gate" | "tunnel"> = {
  gate: { connections: 100, connectionsPerCredential: 16, unauthenticatedMs: 10_000 },
  tunnel: {
    limits: { run: { responseBytes: EGRESS_REQUEST_CAP_BYTES + 64 * 1024, connectionMs: 130_000 } },
    dnsTimeoutMs: 5_000,
    connectTimeoutMs: 10_000,
  },
};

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
  | "runInTx"
  | "secretsStore"
  | "serveStore"
  | "skillEgressKey"
  | "skillEgressStore"
>;

/**
 * The proxy whose socket is in `dir`, or null where the deployment has none.
 * Throws on a directory that is not this user's alone, for the client's sake
 * as much as the listener's.
 */
export async function createSkillEgress(
  core: EgressCore,
  repo: SkillsRepo,
  dir: string | undefined,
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
    run: createRunEgress({ socketPath, credentialKey, issued }),
    listen: (serveInstanceId) => {
      const loadAllow = skillAllowLoader(repo);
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
        start: (ca) =>
          startEgressProxy({
            ...LIMITS,
            socketPath,
            ca,
            credentialKey,
            audit: createEgressAudit({ runInTx, store, issued }),
            admit: (subject) => admitEgress({ runInTx, store, loadAllow }, subject),
          }),
        probe: (at) => probeEgressProxy(at, EGRESS_PROBE_TIMEOUT_MS),
        timing: TIMING,
      });
    },
  };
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
