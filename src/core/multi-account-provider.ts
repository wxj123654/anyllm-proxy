/**
 * MultiAccountProvider — wraps multiple CredentialProviders for the same
 * upstream, with automatic failover on quota exhaustion.
 *
 * Phase 3: mirrors pi-grok-cli's multi-account architecture. When a
 * request fails with a quota error (HTTP 429), the Forwarder calls
 * markExhausted() on this provider, and subsequent requests use the
 * next account in the rotation.
 *
 * This is itself a CredentialProvider adapter — it satisfies the same
 * interface, so the Forwarder doesn't know whether it's talking to one
 * account or many. That's the seam payoff: the Forwarder stays simple.
 *
 * Quota state is cached in-memory with a TTL. When the reset time passes,
 * the account becomes eligible again automatically.
 */

import type { CredentialProvider, AuthHeader, AuthContext, FailoverCapable } from "./credential-provider.js";

interface AccountState {
  provider: CredentialProvider;
  exhaustedUntil: number | null; // Unix ms, null = not exhausted
}

export interface QuotaCacheEntry {
  remaining?: number;
  limit?: number;
  resetsAt?: number;
}

export class MultiAccountProvider implements CredentialProvider, FailoverCapable {
  private accounts: AccountState[];
  private currentIndex = 0;

  constructor(providers: CredentialProvider[]) {
    if (providers.length === 0) {
      throw new Error("MultiAccountProvider requires at least one provider");
    }
    this.accounts = providers.map((p) => ({ provider: p, exhaustedUntil: null }));
  }

  async getAuthHeader(ctx: AuthContext): Promise<AuthHeader> {
    const active = this.getActiveAccount();
    if (!active) {
      throw new Error(`[${ctx.providerId}] All accounts exhausted. Wait for quota reset or add more accounts.`);
    }
    return active.provider.getAuthHeader(ctx);
  }

  async isAuthenticated(): Promise<boolean> {
    // True if at least one account is both authenticated and not exhausted.
    const now = Date.now();
    for (const acc of this.accounts) {
      if (acc.exhaustedUntil !== null && acc.exhaustedUntil > now) continue;
      if (await acc.provider.isAuthenticated()) return true;
    }
    return false;
  }

  /**
   * Mark the current account as exhausted (e.g. after a 429 response).
   * The caller (Forwarder) should retry the request, which will now
   * use the next account.
   *
   * @param resetAtMs When the quota resets (Unix ms). If unknown,
   *                  defaults to 1 hour from now.
   */
  markExhausted(resetAtMs?: number): void {
    const acc = this.accounts[this.currentIndex];
    if (acc) {
      acc.exhaustedUntil = resetAtMs ?? Date.now() + 60 * 60 * 1000;
    }
    this.advance();
  }

  /** Advance to the next non-exhausted account. */
  private advance(): void {
    const n = this.accounts.length;
    for (let i = 1; i <= n; i++) {
      this.currentIndex = (this.currentIndex + 1) % n;
      const acc = this.accounts[this.currentIndex];
      if (acc.exhaustedUntil === null || acc.exhaustedUntil <= Date.now()) {
        return;
      }
    }
    // All exhausted — stay on current, getAuthHeader will throw.
  }

  /** Get the current active account, or null if all are exhausted. */
  private getActiveAccount(): AccountState | null {
    const now = Date.now();
    const n = this.accounts.length;

    for (let i = 0; i < n; i++) {
      const idx = (this.currentIndex + i) % n;
      const acc = this.accounts[idx];
      if (acc.exhaustedUntil === null || acc.exhaustedUntil <= now) {
        this.currentIndex = idx;
        return acc;
      }
    }
    return null;
  }

  /** Number of accounts, for status display. */
  get accountCount(): number {
    return this.accounts.length;
  }

  /** Number of currently active (non-exhausted) accounts. */
  get activeCount(): number {
    const now = Date.now();
    return this.accounts.filter((a) => a.exhaustedUntil === null || a.exhaustedUntil <= now).length;
  }
}
