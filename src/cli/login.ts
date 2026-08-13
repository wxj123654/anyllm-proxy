#!/usr/bin/env node
/**
 * anyllm login <provider-id>
 *
 * Triggers the OAuth flow for a provider. Supports three flow types:
 *   - RFC 8628 device code (grok): form-urlencoded usercode + token poll.
 *   - OpenAI device auth (codex): JSON usercode + poll → auth-code exchange.
 *   - Authorization code / manual paste (claude): open authorize URL, user
 *     copies the code from the callback page and pastes it here.
 *
 * Usage:
 *   npx tsx src/cli/login.ts grok
 *   npm run login -- grok
 *
 * Security: OAuth configs are imported from the provider modules (single
 * source of truth). The providerId is matched against a known set. All
 * OAuth endpoints are hardcoded constants in the provider files — there
 * is no path from argv to any fetch URL. OAuthCredentialProvider
 * additionally enforces a host allowlist on all its requests.
 */

import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { loadConfig } from "../config.js";
import { JsonFileCredentialStore } from "../store/credentials.js";
import { OAuthCredentialProvider, type OAuthProviderConfig } from "../core/oauth-provider.js";
import { GROK_OAUTH_CONFIG } from "../providers/grok.js";
import { CODEX_OAUTH_CONFIG } from "../providers/codex.js";
import { CLAUDE_OAUTH_CONFIG } from "../providers/claude.js";

// Single source of truth: OAuth configs imported from provider modules.
const OAUTH_CONFIGS: Record<string, OAuthProviderConfig> = {
  grok: GROK_OAUTH_CONFIG,
  codex: CODEX_OAUTH_CONFIG,
  claude: CLAUDE_OAUTH_CONFIG,
};

async function main(): Promise<void> {
  const arg = process.argv[2];
  const config = OAUTH_CONFIGS[arg];
  if (!config) {
    console.error("Usage: anyllm login <provider-id>");
    console.error(`OAuth providers: ${Object.keys(OAUTH_CONFIGS).join(", ")}`);
    process.exit(1);
  }

  const appConfig = loadConfig();
  const store = new JsonFileCredentialStore(appConfig.dataDir);
  const provider = new OAuthCredentialProvider(config, store);

  console.log(`Starting OAuth login for ${config.providerId}...\n`);

  if (config.flow === "authcode") {
    await authCodeLogin(provider);
  } else {
    await deviceCodeLogin(provider);
  }
}

/** Device-code flow: URL + short code, poll until authorised. */
async function deviceCodeLogin(provider: OAuthCredentialProvider): Promise<void> {
  const result = await provider.login();

  console.log("=".repeat(52));
  console.log("  Open this URL in your browser:");
  console.log(`  ${result.verificationUri}`);
  console.log("");
  console.log(`  Enter code: ${result.userCode}`);
  console.log("=".repeat(52));
  console.log(`\nWaiting for authorisation (code expires in ${Math.ceil(result.expiresIn / 60)} min)...`);

  // Use the device code's actual expiry, with a small grace period.
  const deadline = Date.now() + (result.expiresIn + 30) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (await provider.isAuthenticated()) {
      console.log("\nLogin successful. Token stored.");
      process.exit(0);
    }
  }

  console.error("\nLogin timed out.");
  process.exit(1);
}

/** Auth-code flow: open authorize URL, user pastes code manually. */
async function authCodeLogin(provider: OAuthCredentialProvider): Promise<void> {
  const { url, verifier, state } = await provider.buildAuthorizeUrl();

  console.log("=".repeat(52));
  console.log("  Open this URL in your browser and authorise:");
  console.log(`  ${url}`);
  console.log("=".repeat(52));
  console.log("\nAfter authorising, you'll see a code on the page.");
  console.log("Copy the code (the part before #) and paste it below.\n");

  const rl = readline.createInterface({ input, output });
  const code = (await rl.question("Enter authorization code: ")).trim();
  rl.close();

  if (!code) {
    console.error("No code entered. Aborting.");
    process.exit(1);
  }

  console.log("\nExchanging code for tokens...");
  await provider.exchangeAuthCode(code, verifier, state);
  console.log("Login successful. Token stored.");
  process.exit(0);
}

main().catch((err) => {
  console.error("Login error:", err);
  process.exit(1);
});
