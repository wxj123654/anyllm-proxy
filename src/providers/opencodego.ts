/**
 * OpenCode Go — subscription-backed OpenAI-compatible API.
 *
 * OpenCode Go is a flat-rate subscription ($5-10/mo) that aggregates ~25
 * models (grok-4.5, deepseek-v4-pro, glm-5.2, kimi-k3, etc.) behind a
 * single OpenAI-compatible endpoint at opencode.ai/zen/go/v1.
 *
 * Auth: API key derived from the subscription. No interactive OAuth here
 * — the user obtains the key from their OpenCode Go subscription page.
 */

import type { ProviderConfig } from "./registry.js";
import { ApiKeyCredentialProvider } from "../core/apikey-provider.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";

export function opencodegoProvider(_store: JsonFileCredentialStore): ProviderConfig {
  return {
    id: "opencodego",
    name: "OpenCode Go",
    upstreamBaseUrl: "https://opencode.ai/zen/go/v1",
    credential: new ApiKeyCredentialProvider({
      providerId: "opencodego",
      envVar: "OPENCODE_API_KEY",
    }),
  };
}
