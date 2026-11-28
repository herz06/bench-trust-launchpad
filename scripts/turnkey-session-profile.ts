/**
 * Makes Bench's signing-only session profile in Bench's Turnkey organization
 * (app/lib/server/session-profile.ts; docs/connections-and-approvals.md,
 * Wallet authority), once per organization, and prints its id for
 * TURNKEY_SESSION_PROFILE_ID. Turnkey can't change a profile afterwards: a
 * new scope is a new profile and a new id.
 *
 *   npm run turnkey:session-profile -- --dry-run   what it would make
 *   npm run turnkey:session-profile -- --create    make it, print its id
 *   npm run turnkey:session-profile -- --check     read the profile behind
 *     TURNKEY_SESSION_PROFILE_ID and compare its name, scope and expiry
 *     with Bench's (at go-live, against the production organization; the
 *     second review's H-12): exit code 0 only when all three are Bench's
 *
 * Uses the parent organization's API key from the environment or .env.local,
 * and prints no key. The fake organization (TURNKEY_FAKE=1) has its own
 * profile and needs none. Exit code 0 when done, 1 on a failure, 2 for a
 * usage error.
 */
import { Turnkey } from "@turnkey/sdk-server";
import {
  profileDifferences,
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
} from "../app/lib/server/session-profile";

const USAGE =
  "Usage: npm run turnkey:session-profile -- --dry-run | --create | --check";

async function main(argv: readonly string[]): Promise<number> {
  const mode = argv.length === 1 ? argv[0] : null;
  if (mode !== "--dry-run" && mode !== "--create" && mode !== "--check") {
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
  const api = () =>
    new Turnkey({
      apiBaseUrl: (
        process.env.TURNKEY_API_URL ?? "https://api.turnkey.com"
      ).replace(/\/+$/, ""),
      defaultOrganizationId: organizationId,
      apiPublicKey,
      apiPrivateKey,
    }).apiClient();
  if (mode === "--check") {
    const id = process.env.TURNKEY_SESSION_PROFILE_ID;
    if (!id) {
      console.error("Needs TURNKEY_SESSION_PROFILE_ID: the profile to check.");
      return 2;
    }
    try {
      const { sessionProfiles } = await api().getSessionProfiles({
        organizationId,
      });
      const differences = profileDifferences(sessionProfiles ?? [], id);
      if (differences.length === 0) {
        console.log(
          `The profile ${id} is Bench's: "${SESSION_PROFILE_NAME}", Bench's scope, at most ${SESSION_PROFILE_SECONDS} seconds.`
        );
        return 0;
      }
      console.error(`The profile ${id} isn't Bench's:`);
      for (const difference of differences) console.error(`  ${difference}`);
      return 1;
    } catch (error) {
      console.error(
        "Turnkey refused:",
        error instanceof Error ? error.message : "unknown error"
      );
      return 1;
    }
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
  try {
    const result = await api().createSessionProfile({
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
