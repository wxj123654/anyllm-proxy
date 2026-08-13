/**
 * HTTP server — mounts one catch-all router per provider.
 *
 * Each provider gets /<id>/v1/*. The forward() function does all the work;
 * the router is a one-liner. Changing how requests are forwarded means
 * editing core/forwarder.ts, not 6 routers.
 *
 * F5/F8 fix: the `enabled` flag and `kind` discriminator are deleted.
 * Provider readiness is determined uniformly by credential.isAuthenticated(),
 * and auth-failure hints come from CredentialError.hint (thrown inside forward).
 */

import express, { type Express, type Request, type Response } from "express";
import { buildRegistry, type ProviderConfig } from "./providers/registry.js";
import { forward, ForwarderError } from "./core/forwarder.js";
import { CredentialError } from "./core/credential-provider.js";
import type { JsonFileCredentialStore } from "./store/credentials.js";

export function createServer(store: JsonFileCredentialStore): Express {
  const app = express();

  // Parse JSON bodies. Limit is generous (50MB) so multimodal requests with
  // inline base64 images fit; vision answers still come back as text.
  app.use(express.json({ limit: "50mb" }));

  const registry = buildRegistry(store);

  // Health + discovery endpoint.
  app.get("/", async (_req: Request, res: Response) => {
    const providers = [];
    for (const [id, config] of registry) {
      const authenticated = await config.credential.isAuthenticated();
      providers.push({
        id,
        name: config.name,
        authenticated,
        path: `/${id}/v1`,
      });
    }
    res.json({ service: "anyllm-proxy", version: "0.1.0", providers });
  });

  // Mount one catch-all per provider.
  for (const [, config] of registry) {
    mountProvider(app, config);
  }

  // 404 for unknown providers.
  app.use((req: Request, res: Response) => {
    res.status(404).json({
      error: `Unknown provider path: ${req.path}`,
      hint: "GET / to see available providers",
    });
  });

  // Global error handler: convert body-parser / route errors to JSON.
  app.use((err: Error, _req: Request, res: Response, _next: unknown) => {
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({ error: "Malformed JSON in request body" });
      return;
    }
    console.error("[server] unhandled error:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "internal server error" });
    }
  });

  return app;
}

function mountProvider(app: Express, config: ProviderConfig): void {
  const base = `/${config.id}/v1`;

  const handler = async (req: Request, res: Response) => {
    try {
      await forward(req, res, toForwarderConfig(config));
    } catch (err) {
      if (err instanceof CredentialError) {
        if (!res.headersSent) {
          res.status(401).json({ error: err.message, hint: err.hint });
        }
        return;
      }
      if (err instanceof ForwarderError) {
        if (!res.headersSent) {
          res.status(err.statusCode).json({ error: err.message });
        }
        return;
      }
      console.error(`[${config.id}] unhandled forward error:`, err);
      if (!res.headersSent) {
        res.status(500).json({ error: "internal proxy error" });
      }
    }
  };

  app.all(`${base}/*`, handler);
  app.all(base, handler);
}

/** Map ProviderConfig (registry) → ForwarderConfig (core). */
function toForwarderConfig(config: ProviderConfig): import("./core/forwarder.js").ForwarderConfig {
  return {
    providerId: config.id,
    upstreamBaseUrl: config.upstreamBaseUrl,
    credential: config.credential,
    extraHeaders: config.extraHeaders,
    modelMapping: config.modelMapping,
    protocol: config.protocol,
    sseTransformer: config.sseTransformer,
    timeoutMs: config.timeoutMs,
  };
}
