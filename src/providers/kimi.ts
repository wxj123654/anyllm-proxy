/**
 * Kimi (Moonshot AI) — pure API key, OpenAI-compatible.
 *
 * No OAuth path exists for Kimi (verified). This is the simplest provider:
 * an ApiKeyCredentialProvider + passthrough forwarding.
 */

import type { ProviderConfig } from "./registry.js";
import { ApiKeyCredentialProvider } from "../core/apikey-provider.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";

export function kimiProvider(_store: JsonFileCredentialStore): ProviderConfig {
  return {
    id: "kimi",
    name: "Kimi (Moonshot)",
    upstreamBaseUrl: "https://api.moonshot.ai/v1",
    credential: new ApiKeyCredentialProvider({
      providerId: "kimi",
      envVar: "MOONSHOT_API_KEY",
    }),
  };
}
