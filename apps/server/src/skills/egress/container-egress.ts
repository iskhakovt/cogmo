import type { Result } from "neverthrow";
import { EGRESS_CA_BUNDLE_TARGET, type EgressSocketSpec } from "../../sandbox/index.js";
import { EGRESS_BRIDGE_PORT } from "../protocol.js";
import type { SkillEgressStore } from "../store/egress.js";
import { type CaBundleDeps, type CaBundleError, writeCaBundle } from "./ca-bundle.js";
import {
  type EgressMask,
  type EgressSubject,
  egressMask,
  mintEgressCredential,
  proxyUrl,
} from "./credential.js";
import { EGRESS_PROBE_TIMEOUT_MS, probeEgressProxy } from "./probe.js";

/** What a worker's or a register's session is created with to have the proxy as its one way out. */
export interface ContainerEgressSession {
  egressSocket: EgressSocketSpec;
  /** The container's own environment. No secret is in it. */
  env: Readonly<Record<string, string>>;
  /** The CA generation that was active when the session's bundle was made. */
  caGeneration: number;
}

/** A subject's credential, for one process inside a session. */
export interface EgressGrant {
  /** The proxy variables that carry it. */
  proxyEnv: Readonly<Record<string, string>>;
  /** Hides it in what the process writes. */
  mask: EgressMask;
}

/** The container tier's side of the egress proxy (design/skills-egress.md → Egress proxy → One path). */
export interface ContainerEgress {
  /** For one session about to be created; an error means it has no way out. */
  session(): Promise<Result<ContainerEgressSession, CaBundleError>>;
  /** The generation a worker has to trust to run another task; null before the first proxy. */
  activeCaGeneration(): Promise<number | null>;
  grant(subject: EgressSubject): EgressGrant;
  /** Whether the proxy answers this process. */
  healthy(): Promise<boolean>;
}

/**
 * What the usual HTTP clients read for the certificates they trust: OpenSSL
 * and Python's `ssl` (so `urllib`, `httpx` and `aiohttp`) and uv the first,
 * `requests` and botocore the second.
 */
const CA_ENV = {
  SSL_CERT_FILE: EGRESS_CA_BUNDLE_TARGET,
  REQUESTS_CA_BUNDLE: EGRESS_CA_BUNDLE_TARGET,
} as const;

export function createContainerEgress(deps: {
  /** The gate's socket. */
  socketPath: string;
  credentialKey: Uint8Array;
  store: Pick<SkillEgressStore, "getActiveCa" | "listTrustedCas">;
  bundle: Omit<CaBundleDeps, "store">;
}): ContainerEgress {
  const { socketPath, credentialKey, store, bundle } = deps;
  return {
    session: async () =>
      (await writeCaBundle({ ...bundle, store })).map(({ path, generation }) => ({
        egressSocket: { targetPath: socketPath, caBundlePath: path },
        env: CA_ENV,
        caGeneration: generation,
      })),
    activeCaGeneration: async () =>
      (await bundle.runInTx((tx) => store.getActiveCa(tx)))?.generation ?? null,
    grant: (subject) => {
      const credential = mintEgressCredential(credentialKey, subject);
      const url = proxyUrl(credential, EGRESS_BRIDGE_PORT);
      return {
        // Both spellings: a client reads one or the other.
        proxyEnv: { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url },
        mask: egressMask(credential),
      };
    },
    healthy: () => probeEgressProxy(socketPath, EGRESS_PROBE_TIMEOUT_MS),
  };
}
