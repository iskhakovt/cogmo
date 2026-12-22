import { ok } from "neverthrow";
import { mock } from "vitest-mock-extended";
import type { ContainerEgress, EgressGrant } from "../skills/egress/container-egress.js";
import {
  type EgressSubject,
  egressMask,
  mintEgressCredential,
  proxyUrl,
} from "../skills/egress/credential.js";

/** What a session behind {@link stubContainerEgress} is created with. */
export const EGRESS_SESSION = {
  network: "none",
  egressSocket: { targetPath: "/egress/proxy.sock", caBundlePath: "/sockets/egress-ca/x.pem" },
  env: { SSL_CERT_FILE: "/run/cogmo/egress-ca.pem" },
} as const;

/** `subject`'s grant, of a real credential. */
export function grantOf(subject: EgressSubject): EgressGrant {
  const credential = mintEgressCredential(new Uint8Array(32).fill(1), subject);
  return { proxyEnv: { HTTPS_PROXY: proxyUrl(credential, 3128) }, mask: egressMask(credential) };
}

/** A proxy that is up and has a CA. */
export function stubContainerEgress() {
  const { egressSocket, env } = EGRESS_SESSION;
  const egress = mock<ContainerEgress>();
  egress.session.mockResolvedValue(ok({ egressSocket, env, caGeneration: 1 }));
  egress.activeCaGeneration.mockResolvedValue(1);
  egress.healthy.mockResolvedValue(true);
  egress.grant.mockImplementation(grantOf);
  return egress;
}
