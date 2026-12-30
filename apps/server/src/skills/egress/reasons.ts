import * as R from "remeda";

/**
 * What the egress proxy answers in place of an upstream (design/skills-egress.md →
 * Egress proxy → Per request). Every synthesised reply names its reason in
 * `EGRESS_REASON_HEADER`.
 */

export const EGRESS_REASON_HEADER = "x-cogmo-egress";

/** Each reason with the status its reply carries. */
export const EGRESS_REFUSAL_STATUS = {
  credential_missing: 407,
  credential_revoked: 407,
  host_not_allowed: 403,
  blocked_address: 403,
  not_http: 403,
  too_large: 413,
  over_limit: 429,
  upstream_error: 502,
  /** A bound secret has no value to send, or one its place cannot hold. */
  credential_unavailable: 502,
  /** The proxy could not judge the request, or could not record it. */
  unavailable: 503,
} as const;

export type EgressRefusalReason = keyof typeof EGRESS_REFUSAL_STATUS;

export function isEgressRefusal(reason: string): reason is EgressRefusalReason {
  return Object.hasOwn(EGRESS_REFUSAL_STATUS, reason);
}

/** The refusals that leave no audit row: no subject to name, or no way to write one. */
const UNRECORDED = ["credential_missing", "unavailable"] as const;

export type RecordedRefusalReason = Exclude<EgressRefusalReason, (typeof UNRECORDED)[number]>;

export function isRecordedRefusal(reason: EgressRefusalReason): reason is RecordedRefusalReason {
  return !R.isIncludedIn(reason, UNRECORDED);
}

export interface EgressReply {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export function refusalReply(reason: EgressRefusalReason): EgressReply {
  return {
    statusCode: EGRESS_REFUSAL_STATUS[reason],
    headers: { [EGRESS_REASON_HEADER]: reason, connection: "close", "content-length": "0" },
    body: "",
  };
}

/** Stands in for the answer to a shadow run's write. */
export function shadowReply(): EgressReply {
  const body = JSON.stringify({ shadowed: true });
  return {
    statusCode: 202,
    headers: {
      [EGRESS_REASON_HEADER]: "shadowed",
      connection: "close",
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
    body,
  };
}

/** `refusalReply` as bytes, for a socket no HTTP response object owns. */
export function rawRefusal(reason: EgressRefusalReason): string {
  const { statusCode, headers } = refusalReply(reason);
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  return [`HTTP/1.1 ${statusCode} Refused`, ...lines, "", ""].join("\r\n");
}
