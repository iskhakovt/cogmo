import { request } from "node:http";
import { EGRESS_REASON_HEADER } from "./reasons.js";

/** Never resolves (RFC 6761), and the proxy answers before it would try. */
const PROBE_URL = "http://probe.invalid/";

/**
 * Whether the egress proxy answers on `port`: a request without a credential
 * gets the refusal that only the proxy gives.
 */
export function probeEgressProxy(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = request(
      {
        host: "127.0.0.1",
        port,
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
