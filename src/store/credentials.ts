/**
 * CredentialStore — a simple JSON-backed key-value store with 0600 permissions.
 *
 * This is the persistence seam. OAuthCredentialProvider depends on this
 * interface, not on any concrete filesystem layout — so tests can swap
 * in an in-memory store without touching OAuth logic.
 *
 * Production adapter: JsonFileCredentialStore (writes to
 * ~/.anyllm-proxy/credentials.json, chmod 0600).
 * Test adapter: InMemoryCredentialStore (same interface, no disk).
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

export interface CredentialStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// JSON file adapter
// ---------------------------------------------------------------------------

export class JsonFileCredentialStore implements CredentialStore {
  private readonly filePath: string;
  private cache: Record<string, unknown> | null = null;
  private cachedMtimeMs: number | null = null;
  private writeLock: Promise<void> = Promise.resolve();

  constructor(dataDir?: string) {
    const dir = dataDir ?? path.join(os.homedir(), ".anyllm-proxy");
    this.filePath = path.join(dir, "credentials.json");
  }

  /**
   * Load the credentials file. Checks mtime on every call so that external
   * writes (e.g. `anyllm login` in a separate process) are picked up
   * without restarting the server.
   */
  private async load(): Promise<Record<string, unknown>> {
    try {
      const stat = await fs.stat(this.filePath);
      // If cache is fresh (same mtime), reuse it.
      if (this.cache !== null && this.cachedMtimeMs === stat.mtimeMs) {
        return this.cache;
      }
      // File changed on disk (or first load) — re-read.
      const raw = await fs.readFile(this.filePath, "utf-8");
      this.cache = JSON.parse(raw);
      this.cachedMtimeMs = stat.mtimeMs;
    } catch {
      // File doesn't exist or is unreadable.
      this.cache = {};
      this.cachedMtimeMs = null;
    }
    return this.cache!;
  }

  async get<T>(key: string): Promise<T | null> {
    const data = await this.load();
    return (data[key] as T) ?? null;
  }

  async set<T>(key: string, value: T): Promise<void> {
    // Serialize writes so concurrent refreshes don't clobber each other.
    this.writeLock = this.writeLock.then(async () => {
      const data = await this.load();
      data[key] = value;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
      // Best-effort chmod (Windows ignores this, Unix enforces).
      try { await fs.chmod(this.filePath, 0o600); } catch { /* platform-dependent */ }
      this.cache = data;
      // Update mtime cache so the next load() doesn't re-read needlessly.
      try {
        const stat = await fs.stat(this.filePath);
        this.cachedMtimeMs = stat.mtimeMs;
      } catch { /* ignore */ }
    });
    await this.writeLock;
  }

  async delete(key: string): Promise<void> {
    this.writeLock = this.writeLock.then(async () => {
      const data = await this.load();
      delete data[key];
      await fs.writeFile(this.filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
      this.cache = data;
      try {
        const stat = await fs.stat(this.filePath);
        this.cachedMtimeMs = stat.mtimeMs;
      } catch { /* ignore */ }
    });
    await this.writeLock;
  }
}

// ---------------------------------------------------------------------------
// In-memory adapter (for tests)
// ---------------------------------------------------------------------------

export class InMemoryCredentialStore implements CredentialStore {
  private data = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | null> {
    return (this.data.get(key) as T) ?? null;
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}
