import type { CtxHttp } from "../ctx-http.js";
import { mintEgressCredential } from "./credential.js";
import type { IssuedSecrets } from "./issued-secrets.js";
import { probeEgressProxy } from "./probe.js";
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

/** Past this, the proxy counts as down (design/skills.md → Egress proxy → Credential lifecycle). */
const PROBE_TIMEOUT_MS = 2_000;

export function createRunEgress(deps: {
  port: number;
  credentialKey: Uint8Array;
  issued: IssuedSecrets;
}): RunEgress {
  const { port, credentialKey, issued } = deps;
  return {
    open: (runId) => {
      const ended = new AbortController();
      issued.open(runId);
      return {
        http: proxiedCtxHttp({
          port,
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
    healthy: () => probeEgressProxy(port, PROBE_TIMEOUT_MS),
  };
}
