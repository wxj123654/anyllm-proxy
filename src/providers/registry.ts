/**
 * Provider registry — the declarative heart of the proxy.
 *
 * After the architecture review, providers are *configurations*, not
 * implementations. Each provider file exports a ProviderConfig: a
 * credential adapter + upstream URL + optional headers/model-mapping/protocol.
 *
 * The registry assembles them. The server iterates over this map to mount
 * one router per provider at /<id>/v1/*.
 *
 * Adding a new provider = adding one entry here + one config file.
 * Zero new modules, zero new logic. That is the leverage the deep
 * modules (CredentialProvider / Forwarder / ProtocolAdapter) buy.
 */

import type { CredentialProvider } from "../core/credential-provider.js";
import type { ProtocolAdapter, SseTransformer } from "../core/protocol/types.js";
import type { JsonFileCredentialStore } from "../store/credentials.js";
import { grokProvider } from "./grok.js";
import { codexProvider } from "./codex.js";
import { claudeProvider } from "./claude.js";
import { kimiProvider } from "./kimi.js";
import { deepseekProvider } from "./deepseek.js";
import { opencodegoProvider } from "./opencodego.js";

export interface ProviderConfig {
  /** Unique id, used in the URL path: /<id>/v1/... */
  id: string;
  /** Human-readable name for logs and CLI. */
  name: string;
  /** Upstream API base URL. */
  upstreamBaseUrl: string;
  /** Credential adapter (OAuth / ApiKey / Static). */
  credential: CredentialProvider;
  /** Extra headers stamped on every upstream request. */
  extraHeaders?: Record<string, string>;
  /** Map caller model names → upstream model names. */
  modelMapping?: Record<string, string>;
  /** Protocol adapter for request/response/path transforms. */
  protocol?: ProtocolAdapter;
  /** Optional SSE transformer for streaming protocol conversion. */
  sseTransformer?: SseTransformer;
  /** Request timeout override (ms). */
  timeoutMs?: number;
}

/**
 * Build the registry. Provider configs are factory functions that take
 * the credential store (so OAuth providers can read/write tokens).
 */
export function buildRegistry(store: JsonFileCredentialStore): Map<string, ProviderConfig> {
  const factories = [
    grokProvider,
    codexProvider,
    claudeProvider,
    kimiProvider,
    deepseekProvider,
    opencodegoProvider,
  ];

  const registry = new Map<string, ProviderConfig>();
  for (const factory of factories) {
    const config = factory(store);
    registry.set(config.id, config);
  }
  return registry;
}
