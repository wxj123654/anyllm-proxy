/**
 * Protocol adapters — protocol shape is orthogonal to provider identity.
 *
 * F7 fix: split into two interfaces:
 *   - ProtocolAdapter: stateless request/response/path transforms.
 *   - SseTransformer: stateful per-stream SSE event transforms.
 *
 * A provider declares a ProtocolAdapter (always) and optionally a
 * SseTransformer (only if the upstream protocol differs in streaming).
 * This separation makes the stateless contract explicit and isolates
 * streaming mutability behind its own seam.
 */

export interface ProtocolContext {
  modelMapping?: Record<string, string>;
  path: string;
  status?: number;
}

/** A parsed SSE event from the upstream stream. */
export interface SseEvent {
  event?: string;
  data: string;
}

/** Result of transforming an upstream SSE event. */
export interface SseTransformResult {
  events: SseEvent[];
  done?: boolean;
}

/**
 * Stateless protocol transform — request body, response body, and path mapping.
 * All methods are pure (no mutable state).
 */
export interface ProtocolAdapter {
  transformRequest(body: unknown, ctx: ProtocolContext): unknown;
  transformResponse(rawBody: string, ctx: ProtocolContext): string;
  mapPath(subPath: string): string;
}

/**
 * Stateful SSE event transformer — converts upstream SSE events to
 * downstream format (e.g. Responses API events → CC delta chunks).
 *
 * Each instance holds per-stream state (response id, chunk index, etc.).
 * The Forwarder MUST call cloneForStream() to get an isolated instance
 * per concurrent request.
 */
export interface SseTransformer {
  transformSseChunk(event: SseEvent): SseTransformResult;
  cloneForStream(): SseTransformer;
}

/**
 * Combined type for providers that need both protocol transform and
 * SSE streaming transform. The provider config carries a ProtocolAdapter
 * and optionally a SseTransformer factory.
 */
export interface ProtocolAdapterWithSse extends ProtocolAdapter, SseTransformer {}
