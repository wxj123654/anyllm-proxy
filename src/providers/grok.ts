/**
 * Grok (xAI SuperGrok) — OAuth + cli-chat-proxy.
 *
 * Auth: OAuth2 device-code flow against auth.x.ai. Routes through
 * cli-chat-proxy.grok.com to use the SuperGrok subscription quota
 * (not billed API credits). Requires special headers that the proxy
 * validates to confirm the session.
 *
 * The OAuth logic lives in core/oauth-provider.ts — this file only
 * supplies the configuration (client_id, endpoints, scopes, headers).
 */

import type { ProviderConfig } from "./registry.js";
import { OAuthCredentialProvider } from "../core/oauth-provider.js";
import type { OAuthProviderConfig } from "../core/oauth-provider.js";
import { StaticTokenProvider } from "../core/static-token-provider.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";

const GROK_CLIENT_VERSION = "0.2.101";

/**
 * Static-token bypass: if XAI_OAUTH_TOKEN is set, skip OAuth entirely.
 * No auto-refresh in this mode (matches pi-grok behaviour).
 */
function resolveCredential(store: JsonFileCredentialStore) {
  if (process.env.XAI_OAUTH_TOKEN) {
    return new StaticTokenProvider({
      providerId: "grok",
      envVar: "XAI_OAUTH_TOKEN",
    });
  }
  return new OAuthCredentialProvider(GROK_OAUTH_CONFIG, store);
}

export const GROK_OAUTH_CONFIG: OAuthProviderConfig = {
  providerId: "grok",
  clientId: "b1a00492-073a-47ea-816f-4c329264a828",
  deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
  tokenUrl: "https://auth.x.ai/oauth2/token",
  scope: "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write",
  deviceCodeExtraParams: { referrer: "grok-build" },
};

export function grokProvider(store: JsonFileCredentialStore): ProviderConfig {
  const credential = resolveCredential(store);
  return {
    id: "grok",
    name: "Grok (xAI SuperGrok)",
    upstreamBaseUrl: "https://cli-chat-proxy.grok.com/v1",
    credential,
    extraHeaders: {
      "x-grok-client-version": GROK_CLIENT_VERSION,
      "x-grok-client-mode": "interactive",
      "X-XAI-Token-Auth": "xai-grok-cli",
      "x-authenticateresponse": "authenticate-response",
      "x-grok-client-identifier": "grok-shell",
    },
  };
}
