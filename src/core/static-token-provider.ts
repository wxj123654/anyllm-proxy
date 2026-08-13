/**
 * StaticTokenProvider — for env-injected OAuth tokens (bypass interactive login).
 *
 * Mirrors pi-grok's XAI_OAUTH_TOKEN pattern: if a user already has a valid
 * access token (e.g. extracted from an official CLI), they can inject it
 * directly without running the device-code flow. Trade-off: no auto-refresh,
 * no JWKS verification. When it expires, the user must re-inject.
 *
 * This is the third adapter at the CredentialProvider seam, satisfying the
 * "two adapters = real seam" principle — we now have three (oauth, apikey,
 * static), confirming CredentialProvider is a genuine abstraction.
 */

import type { CredentialProvider, AuthHeader, AuthContext } from "./credential-provider.js";
import { CredentialError } from "./credential-provider.js";

export interface StaticTokenConfig {
  providerId: string;
  envVar: string;
  /** Header name. Default "Authorization". */
  headerName?: string;
  /** Prefix. Default "Bearer ". */
  prefix?: string;
}

export class StaticTokenProvider implements CredentialProvider {
  constructor(private config: StaticTokenConfig) {}

  async getAuthHeader(_ctx: AuthContext): Promise<AuthHeader> {
    const token = process.env[this.config.envVar];
    if (!token) {
      throw new CredentialError(
        this.config.providerId,
        `Static token not set`,
        `Set ${this.config.envVar} in .env, or run: anyllm login ${this.config.providerId}`,
      );
    }
    const prefix = this.config.prefix ?? "Bearer ";
    return {
      name: this.config.headerName ?? "Authorization",
      value: `${prefix}${token}`,
    };
  }

  async isAuthenticated(): Promise<boolean> {
    return !!process.env[this.config.envVar];
  }
}
