/**
 * Global configuration — resolved from environment variables.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface AppConfig {
  port: number;
  /** Directory for credentials.json. */
  dataDir: string;
}

/**
 * Minimal zero-dependency .env loader.
 *
 * The proxy reads credentials and settings from process.env. Without a
 * .env loader, README's "edit .env" instruction never takes effect — the
 * shell that runs `npm run dev` / `npm start` does not export those vars.
 * This bridges the gap so both entry points (index.ts and cli/login.ts)
 * honour .env without pulling in dotenv.
 *
 * Semantics mirror dotenv's common behaviour:
 *   - Path is <cwd>/.env; absence is not an error (real env vars stand).
 *   - Real environment variables always win — a key already in process.env
 *     is never overwritten.
 *   - Blank lines and `#` comments are skipped; unparseable lines ignored.
 *   - Values wrapped in matching single or double quotes are unquoted.
 */
function loadDotenv(): void {
  const envPath = path.join(process.cwd(), ".env");
  let content: string;
  try {
    content = fs.readFileSync(envPath, "utf-8");
  } catch {
    return; // No .env — rely on real environment variables.
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eq = line.indexOf("=");
    if (eq <= 0) continue; // No '=' or empty key.

    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value[value.length - 1] === '"') ||
        (value[0] === "'" && value[value.length - 1] === "'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadConfig(): AppConfig {
  loadDotenv();
  const port = parseInt(process.env.ANYLLM_PORT ?? "8787", 10);
  const dataDir = process.env.ANYLLM_DATA_DIR ?? path.join(os.homedir(), ".anyllm-proxy");
  return { port, dataDir };
}
