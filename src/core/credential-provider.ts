/**
 * CredentialProvider — the seam between "how a credential is obtained"
 * and "how a credential is used."
 *
 * Adapters:
 *   - OAuthCredentialProvider  (deep: PKCE + device flow + refresh + JWKS)
 *   - ApiKeyCredentialProvider (shallow but justified: a key is a key)
 *   - StaticTokenProvider      (env-injected token, no refresh)
 *   - MultiAccountProvider     (wraps multiple providers with failover)
 *
 * The Forwarder depends only on this interface. Failover-capable providers
 * additionally satisfy FailoverCapable; the Forwarder narrows to that
 * interface with a type guard — no duck-typing.
 */

/**
 * A header name/value pair that authenticates an upstream request.
 */
export interface AuthHeader {
  name: string;
  value: string;
}

/**
 * Context passed to getAuthHeader.
 */
export interface AuthContext {
  providerId: string;
  model?: string;
}

/**
 * The interface every credential adapter satisfies.
 *
 * Invariants:
 *  - Returns a header valid *at call time*. OAuth providers refresh
 *    internally if the cached token is near expiry.
 *  - May throw CredentialError if no credential is available.
 *  - Safe to call concurrently.
 */
export interface CredentialProvider {
  getAuthHeader(ctx: AuthContext): Promise<AuthHeader>;
  isAuthenticated(): Promise<boolean>;
}

/**
 * Capability interface for providers that support multi-account failover.
 *
 * The Forwarder narrows to this interface (via isFailoverCapable) when
 * it needs to handle a 429. Only MultiAccountProvider implements this
 * today — but the seam is explicit and typed, not duck-punched.
 */
export interface FailoverCapable {
  /** Mark the current account as exhausted and rotate to the next. */
  markExhausted(resetAtMs?: number): void;
  /** Total number of accounts under management (bounds retry count). */
  readonly accountCount: number;
}

/** Type guard: does this credential support failover? */
export function isFailoverCapable(cred: CredentialProvider): cred is CredentialProvider & FailoverCapable {
  return "markExhausted" in cred && "accountCount" in cred;
}

export class CredentialError extends Error {
  constructor(
    public readonly providerId: string,
    message: string,
    public readonly hint?: string,
  ) {
    super(`[${providerId}] ${message}${hint ? ` — ${hint}` : ""}`);
    this.name = "CredentialError";
  }
}
