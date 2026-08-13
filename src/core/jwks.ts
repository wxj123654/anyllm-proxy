/**
 * JWKS verification — validates OAuth id_token signatures (ES256).
 *
 * Phase 3: implements the security model from pi-grok. The id_token's
 * signature is verified against the provider's JWKS (discovered via OIDC
 * or configured in OAuthProviderConfig). Verification is optional — if
 * no jwksUri is configured, tokens are accepted without signature checks
 * (matching the trade-off: functionality over strict security).
 *
 * Hardening (from pi-grok discipline):
 *   - Algorithm pinned to ES256 only.
 *   - Forbidden header params: jku, jwk, x5u.
 *   - JWKS cached 1 hour; kid mismatch forces one uncached re-fetch.
 */

import crypto from "node:crypto";

interface Jwk {
  kid?: string;
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  [k: string]: unknown;
}

interface JwksResponse {
  keys: Jwk[];
}

interface JwtHeader {
  alg: string;
  kid?: string;
  typ?: string;
  jku?: string;
  jwk?: unknown;
  x5u?: string;
}

const JWKS_TTL_MS = 60 * 60 * 1000; // 1 hour
const ACCEPTED_ALG = "ES256";

/**
 * JWKS verifier with caching and key-rotation handling.
 * One instance per provider. Thread-safe via promise single-flight on fetch.
 */
export class JwksVerifier {
  private cache: { keys: Jwk[]; fetchedAt: number } | null = null;
  private fetchPromise: Promise<Jwk[]> | null = null;

  constructor(
    private jwksUri: string,
    private providerId: string,
  ) {}

  /**
   * Verify a JWT id_token. Returns true if signature is valid.
   * Throws on malformed tokens, unsupported algorithms, or forbidden header params.
   */
  async verifyIdToken(idToken: string): Promise<boolean> {
    const parts = idToken.split(".");
    if (parts.length !== 3) {
      throw new Error(`[${this.providerId}] Malformed id_token: expected 3 parts`);
    }

    const [headerB64, , signatureB64] = parts;
    const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf-8")) as JwtHeader;

    if (header.alg !== ACCEPTED_ALG) {
      throw new Error(`[${this.providerId}] id_token alg must be ${ACCEPTED_ALG}, got ${header.alg}`);
    }

    // Forbidden header params (anti-JWK-injection).
    if (header.jku || header.jwk || header.x5u) {
      throw new Error(`[${this.providerId}] id_token contains forbidden header param`);
    }

    // Decode signature (raw R||S for ECDSA, base64url).
    const signature = Buffer.from(signatureB64, "base64url");

    // The signing input is "header.payload" (the first two parts joined by ".").
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf-8");

    // Find the matching key.
    const keys = await this.getKeys(header.kid);
    const key = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
    if (!key) {
      throw new Error(`[${this.providerId}] No matching JWKS key for kid=${header.kid ?? "(none)"}`);
    }

    // Verify using WebCrypto (ES256 = ECDSA with P-256 + SHA-256).
    return this.verifyWithKey(key, signingInput, signature);
  }

  /** Force-clear the cache (e.g. on key rotation). */
  clearCache(): void {
    this.cache = null;
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  private async getKeys(kid?: string): Promise<Jwk[]> {
    // Check cache first.
    if (this.cache && Date.now() - this.cache.fetchedAt < JWKS_TTL_MS) {
      if (!kid || this.cache.keys.some((k) => k.kid === kid) || this.cache.keys.length === 1) {
        return this.cache.keys;
      }
      // kid not in cache → force re-fetch (key rotation).
    }

    if (!this.fetchPromise) {
      this.fetchPromise = this.fetchJwks().finally(() => {
        this.fetchPromise = null;
      });
    }
    const keys = await this.fetchPromise;

    if (kid && !keys.some((k) => k.kid === kid)) {
      throw new Error(`[${this.providerId}] kid=${kid} not found in JWKS after re-fetch`);
    }
    return keys;
  }

  private async fetchJwks(): Promise<Jwk[]> {
    const res = await fetch(this.jwksUri, {
      headers: { Accept: "application/json, application/jwk-set+json" },
      redirect: "error",
    });
    if (!res.ok) {
      throw new Error(`[${this.providerId}] JWKS fetch failed: ${res.status}`);
    }
    const data = (await res.json()) as JwksResponse;
    if (!Array.isArray(data.keys)) {
      throw new Error(`[${this.providerId}] JWKS response missing keys array`);
    }
    this.cache = { keys: data.keys, fetchedAt: Date.now() };
    return data.keys;
  }

  private async verifyWithKey(key: Jwk, signingInput: Buffer, signature: Buffer): Promise<boolean> {
    if (key.kty !== "EC" || key.crv !== "P-256" || !key.x || !key.y) {
      throw new Error(`[${this.providerId}] JWKS key is not EC P-256`);
    }

    // ES256 (P-256) raw signatures must be exactly 64 bytes (R||S, 32+32).
    // If the length is wrong, return false rather than letting WebCrypto throw
    // a DataError — a malformed signature is simply invalid, not an exception.
    if (signature.length !== 64) {
      return false;
    }

    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        { kty: key.kty, crv: key.crv, x: key.x, y: key.y, ext: true, key_ops: ["verify"] },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );

      // WebCrypto expects raw R||S format for ECDSA verify.
      return crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        cryptoKey,
        signature,
        signingInput,
      );
    } catch {
      // Key import or verify failure → treat as invalid signature.
      return false;
    }
  }
}
