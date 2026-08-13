/**
 * Forwarder — the second deep module.
 *
 * F2 fix: decomposed into named lifecycle stages (authenticate → fetchUpstream
 * → handleFailover → pipeResponse) so each can be read and modified in isolation.
 *
 * F6 fix: SSE piping unified into a single pipeUpstream() that accepts an
 * optional transform callback — no more duplicated stream plumbing.
 *
 * F7 fix: SSE transform comes from a separate SseTransformer (not mixed into
 * ProtocolAdapter). The Forwarder checks for sseTransformer on the config.
 *
 * Security: non-streaming responses are parsed and re-serialised via
 * res.json(). Redirects are blocked (credential guard). 429 failover is
 * bounded by account count.
 */

import type { Request } from "express";
import type { Response as ExpressResponse } from "express";
import { Readable } from "node:stream";
import type { CredentialProvider } from "./credential-provider.js";
import { isFailoverCapable } from "./credential-provider.js";
import type { ProtocolAdapter, SseTransformer, SseEvent, SseTransformResult } from "./protocol/types.js";
import { PassthroughAdapter } from "./protocol/passthrough.js";
import { SseParser, formatTransformResult } from "../utils/sse.js";

export interface ForwarderConfig {
  providerId: string;
  upstreamBaseUrl: string;
  credential: CredentialProvider;
  extraHeaders?: Record<string, string>;
  modelMapping?: Record<string, string>;
  timeoutMs?: number;
  protocol?: ProtocolAdapter;
  sseTransformer?: SseTransformer;
}

// ---------------------------------------------------------------------------
// Public entry point — orchestrates the lifecycle stages.
// ---------------------------------------------------------------------------

export async function forward(req: Request, res: ExpressResponse, config: ForwarderConfig, retryCount = 0): Promise<void> {
  const authHeader = await authenticate(req, config);
  const upstream = await fetchUpstream(req, config, authHeader);
  if (!upstream) return; // fetch error already handled

  clearTimeout(upstream.timer);

  // Redirect block.
  if (upstream.response.status >= 300 && upstream.response.status < 400) {
    console.error(`[${config.providerId}] blocked redirect (status ${upstream.response.status})`);
    sendJsonError(res, 502, "upstream attempted redirect (blocked)");
    return;
  }

  // 429 failover.
  if (upstream.response.status === 429 && isFailoverCapable(config.credential)) {
    if (await handleFailover(req, res, config, upstream.response, retryCount)) return;
  }

  // Pipe response back (streaming or non-streaming).
  await pipeResponse(req, res, config, upstream.response, upstream.wantsStream);
}

// ---------------------------------------------------------------------------
// Stage 1: Authenticate
// ---------------------------------------------------------------------------

async function authenticate(req: Request, config: ForwarderConfig) {
  try {
    return await config.credential.getAuthHeader({
      providerId: config.providerId,
      model: req.body?.model,
    });
  } catch (err) {
    // Re-throw — the caller (forward) lets it propagate to server.ts catch.
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Stage 2: Fetch upstream
// ---------------------------------------------------------------------------

interface UpstreamResult {
  response: globalThis.Response;
  timer: ReturnType<typeof setTimeout>;
  /** True when the transformed request asked for SSE streaming. */
  wantsStream: boolean;
}

async function fetchUpstream(
  req: Request,
  config: ForwarderConfig,
  authHeader: { name: string; value: string },
): Promise<UpstreamResult | null> {
  const protocol = config.protocol ?? new PassthroughAdapter();
  const timeoutMs = config.timeoutMs ?? 120_000;
  const isGet = req.method === "GET";

  let upstreamBody: string | undefined;
  let wantsStream = false;
  if (!isGet) {
    const transformed = protocol.transformRequest(req.body, {
      modelMapping: config.modelMapping,
      path: req.path,
    });
    // Use transformed body: ResponsesAdapter may force stream=true for ChatGPT Codex.
    wantsStream =
      typeof transformed === "object" &&
      transformed !== null &&
      (transformed as { stream?: boolean }).stream === true;
    upstreamBody = JSON.stringify(transformed);
  }

  const upstreamUrl = buildUpstreamUrl(req, config.upstreamBaseUrl, protocol);

  const headers: Record<string, string> = {
    "User-Agent": "anyllm-proxy/0.1",
    Accept: wantsStream ? "text/event-stream" : "application/json",
    ...config.extraHeaders,
    [authHeader.name]: authHeader.value,
  };
  if (!isGet) headers["Content-Type"] = "application/json";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: upstreamBody,
      redirect: "manual",
      signal: controller.signal,
    });
    return { response, timer, wantsStream };
  } catch (err) {
    clearTimeout(timer);
    // Need access to res — but we don't have it here. Re-throw with context.
    throw new ForwarderError(
      err instanceof Error && err.name === "AbortError" ? 504 : 502,
      err instanceof Error && err.name === "AbortError" ? "upstream timeout" : "upstream request failed",
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// Stage 3: Handle 429 failover
// ---------------------------------------------------------------------------

async function handleFailover(
  req: Request,
  res: ExpressResponse,
  config: ForwarderConfig,
  upstream: globalThis.Response,
  retryCount: number,
): Promise<boolean> {
  const cred = config.credential;
  if (!isFailoverCapable(cred)) return false;

  if (retryCount >= cred.accountCount) {
    sendJsonError(res, 429, "quota exhausted on all accounts");
    return true;
  }

  const resetAfter = parseRateLimitReset(upstream.headers.get("x-ratelimit-reset-tokens"));
  cred.markExhausted(resetAfter);
  console.log(`[${config.providerId}] quota exhausted, failing over (retry ${retryCount + 1}/${cred.accountCount})`);
  await upstream.text().catch(() => {});
  await forward(req, res, config, retryCount + 1);
  return true;
}

// ---------------------------------------------------------------------------
// Stage 4: Pipe response (streaming or non-streaming)
// ---------------------------------------------------------------------------

async function pipeResponse(
  req: Request,
  res: ExpressResponse,
  config: ForwarderConfig,
  upstream: globalThis.Response,
  wantsStream = false,
): Promise<void> {
  const contentType = upstream.headers.get("content-type") ?? "";
  // ChatGPT Codex often returns SSE without a Content-Type header.
  // Treat successful stream requests as SSE when CT is missing/blank.
  const looksLikeSse =
    contentType.includes("text/event-stream") ||
    (wantsStream && upstream.ok && (!contentType || contentType.includes("octet-stream")));

  if (looksLikeSse) {
    const transformer = config.sseTransformer;
    if (transformer) {
      // Clone for per-stream state isolation.
      const streamTransformer = transformer.cloneForStream();
      await pipeUpstream(upstream.body, res, (e) => streamTransformer.transformSseChunk(e));
    } else {
      await pipeUpstream(upstream.body, res);
    }
    return;
  }

  // Non-streaming: parse → re-serialise for safety.
  const raw = await upstream.text();

  // If we expected SSE but got a body that starts with event: (missing CT), stream it.
  if (wantsStream && upstream.ok && raw.startsWith("event:")) {
    const transformer = config.sseTransformer;
    if (transformer) {
      const streamTransformer = transformer.cloneForStream();
      // Re-feed the already-buffered body as a one-shot stream.
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(raw));
          controller.close();
        },
      });
      await pipeUpstream(body, res, (e) => streamTransformer.transformSseChunk(e));
    } else {
      res.setHeader("Content-Type", "text/event-stream");
      res.status(upstream.status).send(raw);
    }
    return;
  }

  const protocol = config.protocol ?? new PassthroughAdapter();
  const transformed = protocol.transformResponse(raw, { status: upstream.status, path: req.path });
  const parsed = safeParseJson(transformed);

  if (parsed === undefined) {
    // Include a short preview so operators can see why JSON parse failed.
    console.error(
      `[${config.providerId}] non-JSON upstream (${upstream.status}) ct=${contentType} body=${raw.slice(0, 200)}`,
    );
    sendJsonError(res, 502, "upstream returned non-JSON response");
    return;
  }

  res.status(upstream.status).json(parsed);
}

// ---------------------------------------------------------------------------
// F6: Unified stream piping (raw or transformed)
// ---------------------------------------------------------------------------

type SseTransformFn = (event: SseEvent) => SseTransformResult;

/**
 * Pipe a web ReadableStream to an Express Response.
 * If transform is provided, each SSE event is parsed, transformed, and
 * re-serialised before writing. Without transform, bytes are piped raw.
 */
async function pipeUpstream(
  webStream: ReadableStream<Uint8Array> | null,
  res: ExpressResponse,
  transform?: SseTransformFn,
): Promise<void> {
  if (!webStream) {
    res.end();
    return;
  }

  const isSse = !!transform;
  if (isSse) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
  }

  res.flushHeaders?.();

  const nodeStream = Readable.fromWeb(webStream as unknown as import("stream/web").ReadableStream);

  // For raw piping without transformation, use simple pipe.
  if (!transform) {
    const passthrough = new SseParser();
    const decoder = new TextDecoder();
    // Raw pipe: just pass bytes through, but still handle content-type.
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        nodeStream.destroy();
        if (!res.writableEnded) res.end();
        resolve();
      };
      nodeStream.on("error", finish);
      nodeStream.on("end", finish);
      res.on("close", finish);
      res.on("error", finish);
      nodeStream.pipe(res);
      void passthrough; void decoder; // kept for potential future use
    });
    return;
  }

  // Transformed SSE piping.
  const parser = new SseParser();
  const decoder = new TextDecoder();

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      nodeStream.destroy();
      if (!res.writableEnded) res.end();
      resolve();
    };

    nodeStream.on("error", (err) => {
      console.error("[sse] stream error:", err);
      finish();
    });

    nodeStream.on("data", (chunk: Buffer | Uint8Array) => {
      const text = decoder.decode(chunk, { stream: true });
      for (const event of parser.feed(text)) {
        try {
          const result = transform(event);
          const output = formatTransformResult(result);
          if (output && !res.writableEnded) res.write(output);
          if (result.done) {
            finish();
            return;
          }
        } catch (err) {
          console.error("[sse] transform error:", err);
          finish();
          return;
        }
      }
    });

    nodeStream.on("end", () => {
      try {
        for (const event of parser.flush()) {
          const result = transform(event);
          const output = formatTransformResult(result);
          if (output && !res.writableEnded) res.write(output);
        }
      } catch (err) {
        console.error("[sse] flush error:", err);
      }
      finish();
    });

    res.on("close", finish);
    res.on("error", finish);
  });
}

// ---------------------------------------------------------------------------
// Error class for fetch stage errors
// ---------------------------------------------------------------------------

class ForwarderError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = "ForwarderError";
  }
}

// Re-export for server.ts to catch.
export { ForwarderError };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildUpstreamUrl(req: Request, baseUrl: string, protocol: ProtocolAdapter): string {
  const match = req.path.match(/^\/[^\/]+\/v1(.*)$/);
  const subPath = match?.[1] ?? req.path;
  return `${baseUrl.replace(/\/+$/, "")}${protocol.mapPath(subPath)}`;
}

function safeParseJson(str: string): unknown {
  try {
    return JSON.parse(str);
  } catch {
    return undefined;
  }
}

function parseRateLimitReset(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();

  const durMatch = trimmed.match(/^(\d+)\s*(ms|s|m|h)$/i);
  if (durMatch) {
    const num = parseInt(durMatch[1], 10);
    const unit = durMatch[2].toLowerCase();
    const multipliers: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
    return Date.now() + num * multipliers[unit];
  }

  const bareNum = Number(trimmed);
  if (!isNaN(bareNum) && bareNum > 0 && /^\d+$/.test(trimmed)) {
    return bareNum < 1e12 ? bareNum * 1000 : bareNum;
  }

  const parsed = Date.parse(trimmed);
  return isNaN(parsed) ? undefined : parsed;
}

function sendJsonError(res: ExpressResponse, status: number, error: string, hint?: string): void {
  const body: Record<string, string> = { error };
  if (hint) body.hint = hint;
  res.status(status).json(body);
}
