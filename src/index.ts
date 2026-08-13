/**
 * anyllm-proxy entry point.
 *
 * Starts the local HTTP server. Provider routing, credential management,
 * and forwarding all happen behind the scenes — see docs/architecture.md.
 */

import { loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { JsonFileCredentialStore } from "./store/credentials.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const store = new JsonFileCredentialStore(config.dataDir);
  const app = createServer(store);

  app.listen(config.port, () => {
    console.log(`anyllm-proxy listening on http://localhost:${config.port}`);
    console.log(`Data directory: ${config.dataDir}`);
    console.log(`Providers: visit http://localhost:${config.port}/ to see status`);
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
