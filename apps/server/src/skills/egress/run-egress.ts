import type { CtxHttp } from "../ctx-http.js";
import { mintEgressCredential } from "./credential.js";
import type { IssuedSecrets } from "./issued-secrets.js";
import { EGRESS_PROBE_TIMEOUT_MS, probeEgressProxy } from "./probe.js";
import { proxiedCtxHttp } from "./proxied-ctx-http.js";

/** What the runner needs of the egress proxy, set where a deployment turns it on. */
export interface RunEgress {
  /** Opens a run's way out, which `close` ends. */
  open(runId: string): RunEgressSession;
  /** Whether the proxy answers this process. */
  healthy(): Promise<boolean>;
}

export interface RunEgressSession {
  http: CtxHttp;
  secretIssued(value: string): void;
  /** Ends the run's requests in flight and forgets its secrets. */
  close(): void;
}

export function createRunEgress(deps: {
  socketPath: string;
  credentialKey: Uint8Array;
  issued: IssuedSecrets;
}): RunEgress {
  const { socketPath, credentialKey, issued } = deps;
  return {
    open: (runId) => {
      const ended = new AbortController();
      issued.open(runId);
      return {
        http: proxiedCtxHttp({
          socketPath,
          credential: mintEgressCredential(credentialKey, { class: "run", runId }),
          signal: ended.signal,
        }),
        secretIssued: (value) => issued.issue(runId, value),
        close: () => {
          ended.abort();
          issued.close(runId);
        },
      };
    },
    healthy: () => probeEgressProxy(socketPath, EGRESS_PROBE_TIMEOUT_MS),
  };
}
