/**
 * DeepSeek — pure API key, OpenAI-compatible.
 *
 * Supports deepseek-v4-pro / deepseek-v4-flash. Also offers an Anthropic-
 * format endpoint at api.deepseek.com/anthropic, but we use the OpenAI-
 * compatible base here for uniformity.
 */

import type { ProviderConfig } from "./registry.js";
import { ApiKeyCredentialProvider } from "../core/apikey-provider.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";

export function deepseekProvider(_store: JsonFileCredentialStore): ProviderConfig {
  return {
    id: "deepseek",
    name: "DeepSeek",
    upstreamBaseUrl: "https://api.deepseek.com",
    credential: new ApiKeyCredentialProvider({
      providerId: "deepseek",
      envVar: "DEEPSEEK_API_KEY",
    }),
    // Legacy aliases → current model names.
    modelMapping: {
      "deepseek-chat": "deepseek-v4-pro",
      "deepseek-reasoner": "deepseek-v4-pro",
      "deepseek-coder": "deepseek-v4-pro",
    },
  };
}
