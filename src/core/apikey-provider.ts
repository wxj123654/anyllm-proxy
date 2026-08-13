/**
 * ApiKeyCredentialProvider — shallow but justified.
 *
 * The deletion test passes: deleting it would force every API-key-based
 * provider to inline the same "read key from env/store, return header"
 * logic. The implementation is small, but the interface (CredentialProvider)
 * is what earns its place — it unifies the Forwarder's contract.
 *
 * The auth header name is configurable because Anthropic API keys use
 * x-api-key while OpenAI-compatible keys use Authorization: Bearer.
 */

import type { CredentialProvider, AuthHeader, AuthContext } from "./credential-provider.js";
import { CredentialError } from "./credential-provider.js";

export interface ApiKeyProviderConfig {
  providerId: string;

  /** Environment variable to read the key from. */
  envVar: string;

  /** Header name for the key. Default: "Authorization". */
  headerName?: string;

  /** Value prefix. Default: "Bearer ". Set to "" for raw key (e.g. x-api-key). */
  prefix?: string;
}

export class ApiKeyCredentialProvider implements CredentialProvider {
  constructor(private config: ApiKeyProviderConfig) {}

  async getAuthHeader(_ctx: AuthContext): Promise<AuthHeader> {
    const key = process.env[this.config.envVar];
    if (!key) {
      throw new CredentialError(
        this.config.providerId,
        `API key not set`,
        `Set ${this.config.envVar} in .env or environment`,
      );
    }
    const prefix = this.config.prefix ?? "Bearer ";
    return {
      name: this.config.headerName ?? "Authorization",
      value: `${prefix}${key}`,
    };
  }

  async isAuthenticated(): Promise<boolean> {
    return !!process.env[this.config.envVar];
  }
}
