/**
 * PassthroughAdapter — the default protocol adapter.
 *
 * OpenAI-compatible request in, OpenAI-compatible request out. The only
 * transformation is model-name remapping (e.g. grok-4.5 → grok-4.5-build),
 * which is configured per-provider.
 */

import type { ProtocolAdapter, ProtocolContext } from "./types.js";

export class PassthroughAdapter implements ProtocolAdapter {
  transformRequest(body: unknown, ctx: ProtocolContext): unknown {
    if (!body || typeof body !== "object" || !ctx.modelMapping) return body;
    const b = body as { model?: string };
    if (b.model && ctx.modelMapping[b.model]) {
      b.model = ctx.modelMapping[b.model];
    }
    return body;
  }

  transformResponse(rawBody: string, _ctx: ProtocolContext): string {
    return rawBody;
  }

  mapPath(subPath: string): string {
    return subPath;
  }
}
