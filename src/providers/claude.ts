/**
 * Claude (Anthropic) — OAuth (manual-paste authcode flow) + Messages API,
 * or API key.
 *
 * Auth mode 1 (OAuth, Claude Pro/Max subscription):
 *   - Manual paste flow: browser opens claude.ai/oauth/authorize → user
 *     authorises → lands on platform.claude.com/oauth/code/callback which
 *     displays the code → user copies and pastes into CLI.
 *   - Must send anthropic-beta: oauth-2025-04-20
 *   - Token sent as Authorization: Bearer (NOT x-api-key)
 *
 * Auth mode 2 (API key, console):
 *   - x-api-key header, no beta header needed.
 *
 * Auth mode 3 (static OAuth token via env):
 *   - CLAUDE_CODE_OAUTH_TOKEN bypasses the interactive flow.
 */

import type { ProviderConfig } from "./registry.js";
import { OAuthCredentialProvider } from "../core/oauth-provider.js";
import type { OAuthProviderConfig } from "../core/oauth-provider.js";
import { ApiKeyCredentialProvider } from "../core/apikey-provider.js";
import { StaticTokenProvider } from "../core/static-token-provider.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";

export const CLAUDE_OAUTH_CONFIG: OAuthProviderConfig = {
  providerId: "claude",
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  authorizeUrl: "https://claude.ai/oauth/authorize",
  tokenUrl: "https://platform.claude.com/v1/oauth/token",
  redirectUri: "https://platform.claude.com/oauth/code/callback",
  scope: "user:inference user:profile user:sessions:claude_code user:mcp_servers",
  flow: "authcode",
};

export function claudeProvider(store: JsonFileCredentialStore): ProviderConfig {
  // Mode 2: API-key mode.
  if (process.env.ANTHROPIC_API_KEY) {
    return {
      id: "claude",
      name: "Claude (Anthropic API Key)",
      upstreamBaseUrl: "https://api.anthropic.com/v1",
      credential: new ApiKeyCredentialProvider({
        providerId: "claude",
        envVar: "ANTHROPIC_API_KEY",
        headerName: "x-api-key",
        prefix: "",
      }),
      extraHeaders: {
        "anthropic-version": "2023-06-01",
      },
    };
  }

  // Mode 3: OAuth static-token bypass.
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      id: "claude",
      name: "Claude (Pro/Max subscription)",
      upstreamBaseUrl: "https://api.anthropic.com/v1",
      credential: new StaticTokenProvider({
        providerId: "claude",
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      }),
      extraHeaders: {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
        "x-app": "cli",
      },
    };
  }

  // Mode 1: Full OAuth (manual-paste authcode flow).
  const credential = new OAuthCredentialProvider(CLAUDE_OAUTH_CONFIG, store);

  return {
    id: "claude",
    name: "Claude (Pro/Max subscription)",
    upstreamBaseUrl: "https://api.anthropic.com/v1",
    credential,
    extraHeaders: {
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
      "x-app": "cli",
    },
  };
}
