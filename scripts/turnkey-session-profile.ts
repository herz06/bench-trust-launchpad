/**
 * Makes Bench's signing-only session profile in Bench's Turnkey organization
 * (app/lib/server/session-profile.ts; docs/connections-and-approvals.md,
 * Wallet authority), once per organization, and prints its id for
 * TURNKEY_SESSION_PROFILE_ID. Turnkey can't change a profile afterwards: a
 * new scope is a new profile and a new id.
 *
 *   npm run turnkey:session-profile -- --dry-run   what it would make
 *   npm run turnkey:session-profile -- --create    make it, print its id
 *
 * Uses the parent organization's API key from the environment or .env.local,
 * and prints no key. The fake organization (TURNKEY_FAKE=1) has its own
 * profile and needs none. Exit code 0 when done, 1 on a failure, 2 for a
 * usage error.
 */
import { Turnkey } from "@turnkey/sdk-server";
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
} from "../app/lib/server/session-profile";

const USAGE = "Usage: npm run turnkey:session-profile -- --dry-run | --create";

async function main(argv: readonly string[]): Promise<number> {
  const mode = argv.length === 1 ? argv[0] : null;
  if (mode !== "--dry-run" && mode !== "--create") {
    console.error(USAGE);
    return 2;
  }
  if (process.env.TURNKEY_FAKE) {
    console.error(
      "TURNKEY_FAKE is set: the fake organization has its own profile."
    );
    return 2;
  }
  const organizationId = process.env.TURNKEY_ORGANIZATION_ID;
  const apiPublicKey = process.env.TURNKEY_API_PUBLIC_KEY;
  const apiPrivateKey = process.env.TURNKEY_API_PRIVATE_KEY;
  if (!organizationId || !apiPublicKey || !apiPrivateKey) {
    console.error(
      "Needs TURNKEY_ORGANIZATION_ID, TURNKEY_API_PUBLIC_KEY and TURNKEY_API_PRIVATE_KEY."
    );
    return 2;
  }
  const profile = {
    sessionProfileName: SESSION_PROFILE_NAME,
    scope: SESSION_PROFILE_SCOPE,
    expirationSeconds: String(SESSION_PROFILE_SECONDS),
    notes:
      "Bench members' signing sessions: signing transactions only, and never a durable-nonce one.",
  };
  console.log(
    `Session profile for ${organizationId}:\n  name  ${profile.sessionProfileName}\n  scope ${profile.scope}\n  at most ${SESSION_PROFILE_SECONDS} seconds`
  );
  if (mode === "--dry-run") return 0;
  const api = new Turnkey({
    apiBaseUrl: (
      process.env.TURNKEY_API_URL ?? "https://api.turnkey.com"
    ).replace(/\/+$/, ""),
    defaultOrganizationId: organizationId,
    apiPublicKey,
    apiPrivateKey,
  }).apiClient();
  try {
    const result = await api.createSessionProfile({
      organizationId,
      ...profile,
    });
    console.log(
      `Made. Set TURNKEY_SESSION_PROFILE_ID=${result.sessionProfileId}`
    );
    return 0;
  } catch (error) {
    // Turnkey's error, without anything of the key.
    console.error(
      "Turnkey refused:",
      error instanceof Error ? error.message : "unknown error"
    );
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
