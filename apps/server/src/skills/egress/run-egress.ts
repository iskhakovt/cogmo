import type { CtxHttp } from "../ctx-http.js";
import type { ContainerEgress } from "./container-egress.js";
import { type EgressMask, egressMask, mintEgressCredential } from "./credential.js";
import type { IssuedSecrets } from "./issued-secrets.js";
import { EGRESS_PROBE_TIMEOUT_MS, probeEgressProxy } from "./probe.js";
import { proxiedCtxHttp } from "./proxied-ctx-http.js";
import type { RegisterEgressDeps } from "./register-egress-down.js";
import { secretPlaceholder } from "./secret-placement.js";

/** What the runner needs of the egress proxy, set where a deployment turns it on. */
export interface RunEgress {
  /** Opens a run's way out, which `close` ends. */
  open(runId: string): RunEgressSession;
  /** Whether the proxy answers this process. */
  healthy(): Promise<boolean>;
  /** The bound secrets a request of the run was refused for want of. */
  unavailableSecrets(runId: string): Promise<ReadonlyArray<string>>;
  /** The container tier's way out, which its workers have wherever `ctx.http` has this one. */
  containers: ContainerEgress;
  /** Where a register's sessions are kept, which its credentials name. */
  registerSessions: RegisterEgressDeps["store"];
  /** Which process serves the proxy. */
  listenerId: RegisterEgressDeps["listenerId"];
}

export interface RunEgressSession {
  http: CtxHttp;
  /** Hides the run's credential, which a container-tier skill holds too. */
  mask: EgressMask;
  /** What the skill gets for the bound secret `name`. */
  placeholder(name: string): string;
  secretIssued(value: string): void;
  /** Ends the run's requests in flight and forgets its secrets. */
  close(): void;
}

export function createRunEgress(deps: {
  socketPath: string;
  credentialKey: Uint8Array;
  issued: IssuedSecrets;
  containers: ContainerEgress;
  registerSessions: RegisterEgressDeps["store"];
  listenerId: RegisterEgressDeps["listenerId"];
  unavailableSecrets: RunEgress["unavailableSecrets"];
}): RunEgress {
  const { socketPath, credentialKey, issued, containers, registerSessions, listenerId } = deps;
  return {
    open: (runId) => {
      const ended = new AbortController();
      const credential = mintEgressCredential(credentialKey, { class: "run", runId });
      issued.open(runId);
      return {
        http: proxiedCtxHttp({
          socketPath,
          credential,
          signal: ended.signal,
        }),
        mask: egressMask(credential),
        placeholder: (name) => secretPlaceholder(credentialKey, runId, name),
        secretIssued: (value) => issued.issue(runId, value),
        close: () => {
          ended.abort();
          issued.close(runId);
        },
      };
    },
    healthy: () => probeEgressProxy(socketPath, EGRESS_PROBE_TIMEOUT_MS),
    unavailableSecrets: deps.unavailableSecrets,
    containers,
    registerSessions,
    listenerId,
  };
}
