import { request } from "node:http";
import { EGRESS_REASON_HEADER } from "./reasons.js";

/** Never resolves (RFC 6761), and the proxy answers before it would try. */
const PROBE_URL = "http://probe.invalid/";

/** Past this, the proxy counts as down (design/skills-egress.md → Egress proxy → Per-run identity). */
export const EGRESS_PROBE_TIMEOUT_MS = 2_000;

/**
 * Whether the egress proxy answers on `socketPath`: a request without a credential
 * gets the refusal that only the proxy gives.
 */
export function probeEgressProxy(socketPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = request(
      {
        socketPath,
        path: PROBE_URL,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        response.resume();
        resolve(
          response.statusCode === 407 &&
            response.headers[EGRESS_REASON_HEADER] === "credential_missing",
        );
      },
    );
    probe.on("error", () => resolve(false));
    probe.end();
  });
}
