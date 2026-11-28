/**
 * The passkey review's finding 9, on a real organization: before a server's
 * first login, Bench reads the parent organization's session profiles and
 * checks that `TURNKEY_SESSION_PROFILE_ID` is Bench's
 * (app/lib/server/turnkey-session.ts: `createProfileCheck`). This runs that
 * same check through the real client, twice: with the profile the settings
 * name, which must pass, and with an id no profile has, which must be
 * refused before any login. Reads only: no sign-in, no sub-organization, no
 * signing quota.
 *
 *   ~/.config/bench/turnkey-test/run.sh repo <worktree> scripts/checks/turnkey/profile-check.ts
 *
 * On the user's TEST organization only, with `.env.turnkey-test`'s settings
 * through that wrapper. Prints no key. Exit code 0 when both hold.
 */
import { Turnkey } from "@turnkey/sdk-server";
import {
  createProfileCheck,
  SessionProfileError,
} from "../../../app/lib/server/turnkey-session";

const organizationId = process.env.TURNKEY_ORGANIZATION_ID ?? "";
const sessionProfileId = process.env.TURNKEY_SESSION_PROFILE_ID ?? "";
const apiPublicKey = process.env.TURNKEY_API_PUBLIC_KEY ?? "";
const apiPrivateKey = process.env.TURNKEY_API_PRIVATE_KEY ?? "";
const apiBaseUrl = (
  process.env.TURNKEY_API_URL || "https://api.turnkey.com"
).replace(/\/+$/, "");
if (!organizationId || !sessionProfileId || !apiPublicKey || !apiPrivateKey) {
  console.error(
    "Missing TURNKEY_ORGANIZATION_ID, TURNKEY_SESSION_PROFILE_ID, TURNKEY_API_PUBLIC_KEY or TURNKEY_API_PRIVATE_KEY."
  );
  process.exit(2);
}

const api = new Turnkey({
  apiBaseUrl,
  defaultOrganizationId: organizationId,
  apiPublicKey,
  apiPrivateKey,
}).apiClient();
const NO_SUCH_PROFILE = "00000000-0000-4000-8000-000000000000";

async function outcome(profile: string): Promise<string> {
  try {
    // A fresh check each time, as a new server process makes it.
    await createProfileCheck()(
      { api } as Parameters<ReturnType<typeof createProfileCheck>>[0],
      { organizationId, sessionProfileId: profile },
      Date.now()
    );
    return "passed";
  } catch (error) {
    return error instanceof SessionProfileError
      ? `refused: ${error.message}`
      : `failed otherwise: ${error instanceof Error ? error.name : "unknown"}`;
  }
}

async function main() {
  const named = await outcome(sessionProfileId);
  console.log(`the profile the settings name: ${named}`);
  const unknown = await outcome(NO_SUCH_PROFILE);
  console.log(`an id no profile has: ${unknown}`);
  const ok = named === "passed" && unknown.startsWith("refused:");
  console.log(ok ? "both hold" : "NOT as expected");
  process.exit(ok ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(
    `stopped: ${error instanceof Error ? error.name : "unknown error"}`
  );
  process.exit(1);
});
