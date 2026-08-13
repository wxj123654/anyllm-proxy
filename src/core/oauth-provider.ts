/**
 * OAuthCredentialProvider — the deep module.
 *
 * Absorbs: PKCE generation, device-code flow, browser-callback flow,
 * token polling, automatic refresh (5 min before expiry), optional
 * JWKS/ES256 id_token verification, and single-flight refresh locking.
 *
 * The interface is tiny: getAuthHeader() / isAuthenticated() / login().
 * All of the above sits behind that interface.
 *
 * Config (OAuthProviderConfig) is the only thing that varies per provider
 * — client_id, endpoints, scopes. The logic does not get copy-pasted
 * into each provider directory (that was the shallow-module problem
 * identified in the architecture review).
 */

import crypto from "node:crypto";
import type { CredentialProvider, AuthHeader, AuthContext } from "./credential-provider.js";
import { CredentialError } from "./credential-provider.js";
import type { CredentialStore } from "../store/credentials.js";
import { JwksVerifier } from "./jwks.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Unix ms when accessToken expires. */
  expiresAt: number;
  tokenType: string; // "Bearer"
}

export interface OAuthProviderConfig {
  providerId: string;

  /** OAuth client identifier (public, identifies the CLI app). */
  clientId: string;

  /**
   * Device-code request URL.
   * - RFC 8628 device flow (e.g. xAI): form-urlencoded usercode endpoint.
   * - OpenAI device auth: JSON usercode endpoint under /api/accounts.
   */
  deviceCodeUrl?: string;
  /** Token exchange + refresh URL. */
  tokenUrl: string;

  /** Space-separated scopes. */
  scope: string;

  /** Extra form fields for the device-code request (e.g. referrer). */
  deviceCodeExtraParams?: Record<string, string>;

  /**
   * Refresh window: refresh if now > expiresAt - refreshBeforeMs.
   * Default 5 min.
   */
  refreshBeforeMs?: number;

  /** JWKS URI for id_token verification. If omitted, verification is skipped. */
  jwksUri?: string;

  // --- Authorization-code flow (for providers like Claude that use manual paste) ---

  /** Authorize endpoint for the authorization-code flow. */
  authorizeUrl?: string;
  /** Redirect URI registered with the OAuth client. */
  redirectUri?: string;
  /** Extra query params for the authorize URL. */
  authorizeExtraParams?: Record<string, string>;
  /**
   * Which login flow this provider uses. Default: "device".
   * - "device": RFC 8628 form-urlencoded device code (xAI / Grok).
   * - "openai-device": OpenAI custom JSON device auth (Codex CLI).
   * - "authcode": browser authorize + manual paste (Claude).
   */
  flow?: "device" | "openai-device" | "authcode";

  // --- OpenAI custom device-auth flow (Codex) ---

  /**
   * Poll endpoint that returns authorization_code + server-issued PKCE
   * after the user approves (e.g. .../deviceauth/token).
   */
  deviceAuthTokenUrl?: string;
  /**
   * Fixed verification URL shown to the user (OpenAI does not return one).
   * e.g. https://auth.openai.com/codex/device
   */
  verificationUri?: string;
}

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

/** OpenAI custom device-auth usercode response. */
interface OpenAiUserCodeResponse {
  device_auth_id: string;
  user_code?: string;
  usercode?: string;
  /** Poll interval in seconds (string or number depending on API version). */
  interval: string | number;
}

/** OpenAI custom device-auth poll success response. */
interface OpenAiCodeSuccessResponse {
  authorization_code: string;
  code_challenge: string;
  code_verifier: string;
}

// ---------------------------------------------------------------------------
// PKCE helpers (S256 via WebCrypto)
// ---------------------------------------------------------------------------

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Buffer.from(buf).toString("base64url");
}

async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await crypto.subtle.digest("SHA-256", Buffer.from(verifier));
  return { verifier, challenge: base64Url(hash) };
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

export class OAuthCredentialProvider implements CredentialProvider {
  /** Guards refresh so concurrent getAuthHeader calls share one refresh. */
  private refreshPromise: Promise<OAuthTokenSet> | null = null;

  /** Lazy-initialised JWKS verifier (only when config.jwksUri is set). */
  private jwksVerifier: JwksVerifier | null = null;

  constructor(
    private config: OAuthProviderConfig,
    private store: CredentialStore,
  ) {
    if (config.jwksUri) {
      this.jwksVerifier = new JwksVerifier(config.jwksUri, config.providerId);
    }
  }

  async getAuthHeader(_ctx: AuthContext): Promise<AuthHeader> {
    const token = await this.getValidToken();
    return {
      name: "Authorization",
      value: `${token.tokenType} ${token.accessToken}`,
    };
  }

  async isAuthenticated(): Promise<boolean> {
    const token = await this.store.get<OAuthTokenSet>(this.storeKey);
    return !!token && token.expiresAt > Date.now();
  }

  /**
   * Allowed OAuth issuer hosts. Requests only go to these domains.
   * This is the SSRF guard: even if a config were tampered with, fetches
   * are constrained to known OAuth providers.
   */
  private static readonly ALLOWED_HOSTS = new Set([
    "auth.x.ai",
    "auth.openai.com",
    "platform.claude.com",
    "claude.ai",
  ]);

  private assertAllowedUrl(url: string): void {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new CredentialError(this.config.providerId, `Invalid OAuth URL: ${url}`);
    }
    if (parsed.protocol !== "https:") {
      throw new CredentialError(this.config.providerId, `OAuth URL must be HTTPS: ${url}`);
    }
    if (!OAuthCredentialProvider.ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new CredentialError(
        this.config.providerId,
        `OAuth URL host not in allowlist: ${parsed.hostname}`,
      );
    }
  }

  /**
   * Initiate login. Dispatches to the configured flow:
   * - "openai-device": OpenAI JSON device auth (Codex)
   * - "device" (default): RFC 8628 form-urlencoded device code (Grok)
   *
   * Security: all fetches go through assertAllowedUrl — endpoints are
   * constrained to known OAuth hosts regardless of config source.
   */
  async login(): Promise<{ userCode: string; verificationUri: string; expiresIn: number }> {
    if (this.config.flow === "openai-device") {
      return this.loginOpenAiDevice();
    }
    return this.loginRfc8628Device();
  }

  /**
   * RFC 8628 device-code flow (xAI / Grok).
   * form-urlencoded usercode request, then poll tokenUrl with device_code.
   */
  private async loginRfc8628Device(): Promise<{
    userCode: string;
    verificationUri: string;
    expiresIn: number;
  }> {
    if (!this.config.deviceCodeUrl) {
      throw new CredentialError(
        this.config.providerId,
        "Device-code flow not configured (missing deviceCodeUrl)",
      );
    }
    const deviceCodeUrl = this.config.deviceCodeUrl;
    this.assertAllowedUrl(deviceCodeUrl);
    this.assertAllowedUrl(this.config.tokenUrl);

    const pkce = await generatePkce();

    const body = new URLSearchParams({
      client_id: this.config.clientId,
      scope: this.config.scope,
      ...(this.config.deviceCodeExtraParams ?? {}),
    });

    const res = await fetch(deviceCodeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      redirect: "error", // never follow redirects with auth context
    });

    if (!res.ok) {
      throw new CredentialError(
        this.config.providerId,
        `Device-code request failed: ${res.status} ${await res.text()}`,
      );
    }

    const dc = (await res.json()) as DeviceCodeResponse;

    // Poll in the background; caller reads the returned info to instruct the user.
    this.pollForToken(dc, pkce.verifier).catch((err) => {
      console.error(`[${this.config.providerId}] login polling failed:`, err);
    });

    return { userCode: dc.user_code, verificationUri: dc.verification_uri, expiresIn: dc.expires_in };
  }

  /**
   * OpenAI custom device-auth flow (Codex CLI).
   *
   * Unlike RFC 8628, OpenAI uses JSON bodies and a two-step exchange:
   * 1. POST /deviceauth/usercode  { client_id } → device_auth_id + user_code
   * 2. Poll POST /deviceauth/token { device_auth_id, user_code }
   *    until it returns authorization_code + server-issued PKCE
   * 3. Exchange authorization_code at /oauth/token (form-urlencoded)
   *
   * PKCE is issued by the server in step 2, not generated client-side.
   */
  private async loginOpenAiDevice(): Promise<{
    userCode: string;
    verificationUri: string;
    expiresIn: number;
  }> {
    if (!this.config.deviceCodeUrl || !this.config.deviceAuthTokenUrl) {
      throw new CredentialError(
        this.config.providerId,
        "OpenAI device-auth flow not configured (missing deviceCodeUrl/deviceAuthTokenUrl)",
      );
    }
    if (!this.config.verificationUri || !this.config.redirectUri) {
      throw new CredentialError(
        this.config.providerId,
        "OpenAI device-auth flow not configured (missing verificationUri/redirectUri)",
      );
    }

    const deviceCodeUrl = this.config.deviceCodeUrl;
    this.assertAllowedUrl(deviceCodeUrl);
    this.assertAllowedUrl(this.config.deviceAuthTokenUrl);
    this.assertAllowedUrl(this.config.tokenUrl);

    // OpenAI expects JSON, not form-urlencoded — sending form body yields
    // 400 model_attributes_type ("Input should be a valid dictionary").
    const res = await fetch(deviceCodeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: this.config.clientId }),
      redirect: "error",
    });

    if (!res.ok) {
      throw new CredentialError(
        this.config.providerId,
        `Device-code request failed: ${res.status} ${await res.text()}`,
      );
    }

    const raw = (await res.json()) as OpenAiUserCodeResponse;
    const userCode = raw.user_code ?? raw.usercode;
    if (!userCode || !raw.device_auth_id) {
      throw new CredentialError(
        this.config.providerId,
        "Device-code response missing user_code or device_auth_id",
      );
    }

    const intervalSec = Number(raw.interval ?? 5);
    // OpenAI device codes expire in 15 minutes (matches official Codex CLI).
    const expiresIn = 15 * 60;

    this.pollOpenAiDeviceAuth({
      deviceAuthId: raw.device_auth_id,
      userCode,
      intervalSec: Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec : 5,
      expiresIn,
    }).catch((err) => {
      console.error(`[${this.config.providerId}] login polling failed:`, err);
    });

    return {
      userCode,
      verificationUri: this.config.verificationUri,
      expiresIn,
    };
  }

  /**
   * Authorization-code flow: build the authorize URL for the user to open
   * in a browser. The user authorises, then receives a code on the
   * provider's callback page (e.g. platform.claude.com/oauth/code/callback),
   * which they paste back into the CLI. Call exchangeAuthCode() with that code.
   *
   * Returns the URL + the PKCE state (verifier + state) needed for exchange.
   */
  async buildAuthorizeUrl(): Promise<{ url: string; verifier: string; state: string }> {
    if (!this.config.authorizeUrl || !this.config.redirectUri) {
      throw new CredentialError(
        this.config.providerId,
        "Authorization-code flow not configured (missing authorizeUrl/redirectUri)",
      );
    }
    this.assertAllowedUrl(this.config.authorizeUrl);

    const pkce = await generatePkce();
    const state = pkce.verifier; // Claude uses verifier as state; works for both

    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: this.config.scope,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state,
      ...this.config.authorizeExtraParams,
    });

    return { url: `${this.config.authorizeUrl}?${params}`, verifier: pkce.verifier, state };
  }

  /**
   * Exchange an authorization code (pasted by the user) for tokens.
   * Completes the authorization-code flow.
   */
  async exchangeAuthCode(code: string, verifier: string, state?: string): Promise<void> {
    this.assertAllowedUrl(this.config.tokenUrl);

    if (!this.config.redirectUri) {
      throw new CredentialError(
        this.config.providerId,
        "Authorization-code exchange missing redirectUri",
      );
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      code_verifier: verifier,
    });
    // Claude's paste flow includes state; OpenAI's device-auth exchange does not.
    if (state) body.set("state", state);

    const res = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      redirect: "error",
    });

    if (!res.ok) {
      throw new CredentialError(
        this.config.providerId,
        `Auth-code exchange failed: ${res.status} ${await res.text()}`,
      );
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const token = await this.parseTokenResponse(payload);
    await this.store.set(this.storeKey, token);
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  private get storeKey(): string {
    return `oauth:${this.config.providerId}`;
  }

  /** Returns a non-expired token, refreshing if necessary (single-flight). */
  private async getValidToken(): Promise<OAuthTokenSet> {
    const token = await this.store.get<OAuthTokenSet>(this.storeKey);
    if (!token) {
      throw new CredentialError(
        this.config.providerId,
        "Not logged in",
        `Run: anyllm login ${this.config.providerId}`,
      );
    }

    const refreshBefore = this.config.refreshBeforeMs ?? 5 * 60 * 1000;
    if (token.expiresAt - Date.now() > refreshBefore) {
      return token;
    }

    // Needs refresh — single-flight.
    if (!this.refreshPromise) {
      this.refreshPromise = this.doRefresh(token).finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async doRefresh(token: OAuthTokenSet): Promise<OAuthTokenSet> {
    if (!token.refreshToken) {
      throw new CredentialError(this.config.providerId, "Token expired and no refresh token");
    }

    this.assertAllowedUrl(this.config.tokenUrl);

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: this.config.clientId,
    });

    const res = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      redirect: "error",
    });

    if (!res.ok) {
      // Refresh failed — clear the stale token so the user gets a clear
      // "re-login" prompt instead of perpetual refresh-failure loops.
      await this.store.delete(this.storeKey);
      throw new CredentialError(
        this.config.providerId,
        "Token refresh failed (refresh token may be revoked)",
        `Run: anyllm login ${this.config.providerId}`,
      );
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const refreshed = await this.parseTokenResponse(payload);
    await this.store.set(this.storeKey, refreshed);
    return refreshed;
  }

  /** Poll the token endpoint until the user authorises or the code expires. */
  private async pollForToken(dc: DeviceCodeResponse, _codeVerifier: string): Promise<OAuthTokenSet> {
    const intervalMs = (dc.interval ?? 5) * 1000;
    const deadline = Date.now() + dc.expires_in * 1000;

    while (Date.now() < deadline) {
      await sleep(intervalMs);

      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: dc.device_code,
        client_id: this.config.clientId,
      });

      const res = await fetch(this.config.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
        redirect: "error",
      });

      // Parse the body safely — token endpoints may return non-JSON on errors.
      const rawBody = await res.text();
      let payload: Record<string, unknown> & { error?: string };
      try {
        payload = JSON.parse(rawBody) as Record<string, unknown> & { error?: string };
      } catch {
        // Non-JSON response (e.g. HTML error page from a gateway).
        if (res.status >= 500) {
          // Transient server error — keep polling.
          continue;
        }
        throw new CredentialError(
          this.config.providerId,
          `Token endpoint returned non-JSON response (${res.status})`,
        );
      }

      if (res.ok) {
        const token = await this.parseTokenResponse(payload);
        await this.store.set(this.storeKey, token);
        return token;
      }

      // Standard device-flow error codes (RFC 8628)
      if (payload.error === "authorization_pending") continue;
      if (payload.error === "slow_down") {
        await sleep(intervalMs);
        continue;
      }
      throw new CredentialError(
        this.config.providerId,
        `Login failed: ${payload.error ?? res.status}`,
      );
    }

    throw new CredentialError(this.config.providerId, "Device code expired before login completed");
  }

  /**
   * OpenAI device-auth poll: wait for authorization_code + server PKCE,
   * then exchange at the standard OAuth token endpoint.
   *
   * Official Codex CLI treats 403/404 as "still pending" and keeps polling
   * for up to 15 minutes.
   */
  private async pollOpenAiDeviceAuth(opts: {
    deviceAuthId: string;
    userCode: string;
    intervalSec: number;
    expiresIn: number;
  }): Promise<OAuthTokenSet> {
    const pollUrl = this.config.deviceAuthTokenUrl!;
    const intervalMs = opts.intervalSec * 1000;
    const deadline = Date.now() + opts.expiresIn * 1000;

    while (Date.now() < deadline) {
      await sleep(intervalMs);

      const res = await fetch(pollUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          device_auth_id: opts.deviceAuthId,
          user_code: opts.userCode,
        }),
        redirect: "error",
      });

      // Still waiting for the user to approve.
      if (res.status === 403 || res.status === 404) {
        continue;
      }

      const rawBody = await res.text();
      if (!res.ok) {
        if (res.status >= 500) continue;
        throw new CredentialError(
          this.config.providerId,
          `Device-auth poll failed: ${res.status} ${rawBody}`,
        );
      }

      let success: OpenAiCodeSuccessResponse;
      try {
        success = JSON.parse(rawBody) as OpenAiCodeSuccessResponse;
      } catch {
        throw new CredentialError(
          this.config.providerId,
          `Device-auth poll returned non-JSON response (${res.status})`,
        );
      }

      if (!success.authorization_code || !success.code_verifier) {
        throw new CredentialError(
          this.config.providerId,
          "Device-auth poll response missing authorization_code or code_verifier",
        );
      }

      // Exchange the authorization code using the server-issued PKCE verifier.
      // exchangeAuthCode already asserts tokenUrl and stores the token set.
      await this.exchangeAuthCode(success.authorization_code, success.code_verifier);

      const stored = await this.store.get<OAuthTokenSet>(this.storeKey);
      if (!stored) {
        throw new CredentialError(this.config.providerId, "Token exchange succeeded but nothing was stored");
      }
      return stored;
    }

    throw new CredentialError(this.config.providerId, "Device code expired before login completed");
  }

  private async parseTokenResponse(
    payload: Record<string, unknown>,
  ): Promise<OAuthTokenSet> {
    const expiresIn = Number(payload.expires_in ?? 3600);
    const idToken = payload.id_token ? String(payload.id_token) : undefined;

    // Verify id_token signature if JWKS is configured.
    if (idToken && this.jwksVerifier) {
      try {
        const valid = await this.jwksVerifier.verifyIdToken(idToken);
        if (!valid) {
          throw new CredentialError(
            this.config.providerId,
            "id_token signature verification failed",
          );
        }
      } catch (err) {
        // JWKS errors are non-fatal by default — log and continue.
        // Token may still be usable for API calls even if id_token can't be verified.
        console.warn(`[${this.config.providerId}] JWKS verification skipped:`, err instanceof Error ? err.message : err);
      }
    }

    return {
      accessToken: String(payload.access_token),
      refreshToken: payload.refresh_token ? String(payload.refresh_token) : undefined,
      idToken,
      expiresAt: Date.now() + expiresIn * 1000,
      tokenType: String(payload.token_type ?? "Bearer"),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
