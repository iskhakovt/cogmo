import { EGRESS_CA_BUNDLE_TARGET, type EgressSocketSpec } from "../../sandbox/index.js";
import { EGRESS_BRIDGE_PORT } from "../protocol.js";
import type { SkillEgressStore } from "../store/egress.js";
import { type CaBundleDeps, writeCaBundle } from "./ca-bundle.js";
import { type EgressSubject, mintEgressCredential, proxyUrl } from "./credential.js";
import { EGRESS_PROBE_TIMEOUT_MS, probeEgressProxy } from "./probe.js";

/** What a container-tier worker's session is created with to have the proxy as its one way out. */
export interface WorkerEgressSession {
  egressSocket: EgressSocketSpec;
  /** The container's own environment. No secret is in it. */
  env: Readonly<Record<string, string>>;
  /** The CA generation that was active when the session's bundle was made. */
  caGeneration: number;
}

/** The container tier's side of the egress proxy (design/skills.md → Egress proxy → One path). */
export interface ContainerEgress {
  /** For one session about to be created. Rejects when it could not be given a way out. */
  session(): Promise<WorkerEgressSession>;
  /** The generation a worker has to trust to run another task; null before the first proxy. */
  activeCaGeneration(): Promise<number | null>;
  /** Proxy variables that carry `subject`'s credential, for one process inside a session. */
  proxyEnv(subject: EgressSubject): Readonly<Record<string, string>>;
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
    session: async () => {
      const written = await writeCaBundle({ ...bundle, store });
      if (written.isErr()) {
        throw new Error("the egress proxy has no CA yet: cogmo serve mints it when it starts one");
      }
      const { path, generation } = written.value;
      return {
        egressSocket: { targetPath: socketPath, caBundlePath: path },
        env: CA_ENV,
        caGeneration: generation,
      };
    },
    activeCaGeneration: async () =>
      (await bundle.runInTx((tx) => store.getActiveCa(tx)))?.generation ?? null,
    proxyEnv: (subject) => {
      const url = proxyUrl(mintEgressCredential(credentialKey, subject), EGRESS_BRIDGE_PORT);
      // Both spellings: a client reads one or the other.
      return { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url };
    },
    healthy: () => probeEgressProxy(socketPath, EGRESS_PROBE_TIMEOUT_MS),
  };
}
