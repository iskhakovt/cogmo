import { mock } from "vitest-mock-extended";
import type { ContainerEgress } from "../skills/egress/container-egress.js";
import { type EgressSubject, mintEgressCredential, proxyUrl } from "../skills/egress/credential.js";

/** What a session behind {@link stubContainerEgress} is created with. */
export const EGRESS_SESSION = {
  network: "none",
  egressSocket: { targetPath: "/egress/proxy.sock", caBundlePath: "/sockets/egress-ca/x.pem" },
  env: { SSL_CERT_FILE: "/run/cogmo/egress-ca.pem" },
} as const;

/** The proxy variables that carry `subject`'s credential, a real one. */
export function proxyEnvOf(subject: EgressSubject): Readonly<Record<string, string>> {
  return { HTTPS_PROXY: proxyUrl(mintEgressCredential(new Uint8Array(32).fill(1), subject), 3128) };
}

/** A proxy that is up and has a CA. */
export function stubContainerEgress() {
  const { egressSocket, env } = EGRESS_SESSION;
  const egress = mock<ContainerEgress>();
  egress.session.mockResolvedValue({ egressSocket, env, caGeneration: 1 });
  egress.activeCaGeneration.mockResolvedValue(1);
  egress.healthy.mockResolvedValue(true);
  egress.proxyEnv.mockImplementation(proxyEnvOf);
  return egress;
}
