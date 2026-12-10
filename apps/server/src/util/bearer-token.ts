import { createHash, randomBytes } from "node:crypto";

/**
 * Mint a fresh bearer token, 32 random bytes as base64url, and the SHA-256
 * hash a registry stores (`connectors`, `direct_clients`).
 */
export function newBearerToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomBytes(32).toString("base64url");
  return { rawToken, tokenHash: hashBearerToken(rawToken) };
}

/** SHA-256 (hex) of a raw bearer token: what a registry's `token_hash` holds. */
export function hashBearerToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}
