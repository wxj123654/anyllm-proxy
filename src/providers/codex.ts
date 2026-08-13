/**
 * Codex (OpenAI ChatGPT) — OAuth + Responses API bridge.
 *
 * Auth mode 1 (API key, default):
 *   - OPENAI_API_KEY → standard api.openai.com/v1/responses endpoint.
 *   - ResponsesAdapter converts chat/completions ↔ Responses.
 *   - This is the most reliable path — no attestation header needed.
 *
 * Auth mode 2 (OAuth, ChatGPT subscription):
 *   - Device-code flow against auth.openai.com.
 *   - Routes to chatgpt.com/backend-api/codex/responses.
 *   - ⚠️ Codex's private endpoint requires an undocumented attestation header
 *     (X_OAI_ATTESTATION_HEADER) computed via server-attested logic that
 *     cannot be reproduced from public source. The OAuth token itself is
 *     valid, but the backend may reject requests without attestation.
 *   - For subscription usage, prefer the official `codex` CLI which handles
 *     attestation natively. This OAuth path is provided for completeness.
 */

import type { ProviderConfig } from "./registry.js";
import { OAuthCredentialProvider } from "../core/oauth-provider.js";
import type { OAuthProviderConfig } from "../core/oauth-provider.js";
import { ApiKeyCredentialProvider } from "../core/apikey-provider.js";
import { ResponsesAdapter } from "../core/protocol/responses-bridge.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";

export const CODEX_OAUTH_CONFIG: OAuthProviderConfig = {
  providerId: "codex",
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  // OpenAI custom JSON device-auth (not RFC 8628 form-urlencoded).
  deviceCodeUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
  deviceAuthTokenUrl: "https://auth.openai.com/api/accounts/deviceauth/token",
  tokenUrl: "https://auth.openai.com/oauth/token",
  verificationUri: "https://auth.openai.com/codex/device",
  redirectUri: "https://auth.openai.com/deviceauth/callback",
  scope: "openid profile email offline_access",
  flow: "openai-device",
};

/** Map friendly aliases to ChatGPT Codex model slugs. */
const CODEX_MODEL_MAPPING: Record<string, string> = {
  // Official alias routes to Sol; ChatGPT Codex requires the concrete slug.
  "gpt-5.6": "gpt-5.6-sol",
  "gpt-5.6-sol": "gpt-5.6-sol",
  "gpt-5.6-terra": "gpt-5.6-terra",
  "gpt-5.6-luna": "gpt-5.6-luna",
};

export function codexProvider(store: JsonFileCredentialStore): ProviderConfig {
  // Mode 1: API-key → public /v1/responses endpoint (reliable, no attestation).
  if (process.env.OPENAI_API_KEY) {
    const responsesAdapter = new ResponsesAdapter();
    return {
      id: "codex",
      name: "OpenAI (API Key → Responses)",
      upstreamBaseUrl: "https://api.openai.com/v1",
      credential: new ApiKeyCredentialProvider({
        providerId: "codex",
        envVar: "OPENAI_API_KEY",
      }),
      protocol: responsesAdapter,
      sseTransformer: responsesAdapter,
      modelMapping: CODEX_MODEL_MAPPING,
      extraHeaders: {
        originator: "codex_cli_rs",
      },
    };
  }

  // Mode 2: OAuth (ChatGPT subscription) → private codex endpoint.
  // Constraints: stream=true, store=false, no max_output_tokens.
  // Note: some environments may still require an undocumented attestation header.
  const responsesAdapter = new ResponsesAdapter({ chatgptCodexMode: true });
  const credential = new OAuthCredentialProvider(CODEX_OAUTH_CONFIG, store);

  return {
    id: "codex",
    name: "Codex (ChatGPT subscription)",
    upstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
    credential,
    protocol: responsesAdapter,
    sseTransformer: responsesAdapter,
    modelMapping: CODEX_MODEL_MAPPING,
    extraHeaders: {
      originator: "codex_cli_rs",
    },
  };
}
