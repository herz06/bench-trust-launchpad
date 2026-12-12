/**
 * Runnable check for the verification round's N01-X1, with what R-H-07 and
 * N-18 leave to a live organization: does Turnkey honour an attested stamp
 * inside a member's sub-organization? Such a stamp is a key the caller
 * picks, vouched for by the login token Bench's parent key gets from
 * `oauth2Authenticate` for a member's X code with a nonce for that key. If it
 * is honoured, whoever holds the parent key and a member's X login reaches
 * the wallet without `oauthLogin`, without Bench's profile and without a key
 * for the drift check to see: an issue for Turnkey (switch attested stamps
 * off for member organizations, or limit them to logins).
 *
 *   ~/.config/bench/turnkey-test/run.sh repo <worktree> scripts/checks/turnkey/attested-stamps.ts
 *     [--with-signing] [--narrow] [--existing]
 *
 * On the user's TEST Turnkey organization only (settings from
 * `.env.turnkey-test`): besides the parent key, TURNKEY_X_OAUTH2_CREDENTIAL_ID,
 * TURNKEY_X_CLIENT_ID and the X login's callback (X_REDIRECT_URI, or APP_URL
 * and /auth/turnkey/callback), as a sign-in on the test organization uses.
 * Run it in a terminal: it needs one X login of the user's own (two with
 * --narrow). It prints X's authorize address; open it, sign in with X, and
 * paste the address X sends the browser back to (Bench's page, if it runs,
 * leaves a code it didn't start unused). X's code lasts about 30 seconds,
 * so paste at once. Prints no key, token or code.
 *
 * - A1-A5: with an attested stamp, in a scratch sub-organization whose root
 *   user carries the user's X login (as each member's does) and, for the
 *   clean-up, an API key: the wallets read (A1), a memo signed (A2, only
 *   with --with-signing: it spends the signing quota), a login without a
 *   profile (A3, STAMP_LOGIN), a new API key for the root user (A4,
 *   CREATE_API_KEYS), the wallet exported to a throwaway key (A5; the bundle
 *   is never opened). Any of A3-A5 done is N01-X1 confirmed.
 * - L (N-18): what Turnkey lists for those keys, and for a session Bench
 *   makes (`oauthLogin` with Bench's profile and invalidateExisting), and
 *   what Bench's drift check says of each: only Bench's session may pass.
 *   Then whether A3's and A4's keys still work after that login (K1b, K1c).
 * - W (the go-live watcher): the parent key's view of the sub-organization's
 *   activities, each as the watcher reads a delivery
 *   (app/lib/server/turnkey-watch.ts), and what it would say.
 * - N (--narrow, a second X login; R-H-07's planned fix): a non-root user of
 *   the parent, allowed only the X exchange's two steps and OAUTH_LOGIN under
 *   Bench's profile, gets a token, and its attested stamp is tried again;
 *   its OAUTH_LOGIN without the profile must be refused. First (N0), whether
 *   such a user reads a member's record with no policy at all, as the
 *   scripts' own key would. The user and its policies are deleted at the end.
 *
 * Without --existing, a sub-organization with the user's X login is made
 * for the check: for its minutes the X account is in two sub-organizations
 * of the test organization, so don't sign in there meanwhile. If Turnkey
 * refuses a second one, --existing runs A1-A5 in the X account's own
 * sub-organization instead (A4's key then lives its hour). Exit code 0
 * when every step ran; the last lines say what it settles.
 */
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { generateP256KeyPair } from "@turnkey/crypto";
import { address, type Address } from "@solana/kit";
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
} from "../../../app/lib/server/session-profile";
import {
  activityOfDelivery,
  classifyActivity,
} from "../../../app/lib/server/turnkey-watch";
import { encryptXLogin } from "../../../app/lib/server/turnkey-server";
import { assertOnlyBenchCredentials } from "../../../app/lib/server/turnkey-wallet";
import {
  exchangeXCode,
  sessionKeyNonce,
} from "../../../app/lib/server/x-oauth";
import {
  attestedStamper,
  client,
  deleteScratch,
  line,
  memoTransaction,
  organizationId,
  overQuota,
  parent,
  scratchCount,
  scratchSubOrganization,
  signs,
  stampedClient,
  why,
  type Key,
} from "./check-kit";

const credentialId = process.env.TURNKEY_X_OAUTH2_CREDENTIAL_ID ?? "";
const xClientId = process.env.TURNKEY_X_CLIENT_ID ?? "";
const appUrl = (process.env.APP_URL ?? "").replace(/\/+$/, "");
const redirectUri =
  process.env.X_REDIRECT_URI ||
  (appUrl ? `${appUrl}/auth/turnkey/callback` : "");
if (!credentialId || !xClientId || !redirectUri) {
  console.error(
    "Missing TURNKEY_X_OAUTH2_CREDENTIAL_ID, TURNKEY_X_CLIENT_ID, or X_REDIRECT_URI (or APP_URL)."
  );
  process.exit(2);
}
const flags = new Set(process.argv.slice(2));
const settled: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/** One X login of the user's own: an X code, for a token bound to `key` by the parent's (or `asker`'s) key. */
async function xLoginToken(
  key: Key,
  asker: ReturnType<typeof client>,
  label: string
): Promise<string> {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(24));
  const url = new URL("https://x.com/i/oauth2/authorize");
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: xClientId,
    redirect_uri: redirectUri,
    scope: "users.read tweet.read",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }))
    url.searchParams.set(name, value);
  console.log("");
  console.log(
    `${label}: open this address in a browser and sign in with your own X account:`
  );
  console.log(url.toString());
  const reader = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  // The first line that isn't empty: a command pasted into the terminal
  // often brings a blank line with it, which would otherwise be read as the
  // answer. Every line is heard as it comes, so none is lost; when the input
  // ends without one (no terminal), nothing was pasted.
  process.stdout.write("Then paste the address X sent you back to: ");
  const pasted = await new Promise<string>((resolve) => {
    reader.on("line", (line) => {
      if (line.trim()) resolve(line.trim());
    });
    reader.once("close", () => resolve(""));
  });
  reader.close();
  let code = pasted;
  if (pasted.includes("code=")) {
    const back = new URL(pasted);
    if (back.searchParams.get("state") !== state)
      throw new Error(
        "That address isn't the answer to this login (its state differs)"
      );
    code = back.searchParams.get("code") ?? "";
  }
  if (!code) throw new Error("No X code was pasted");
  // As a sign-in of Bench's does it (completeXLogin), with the key asked about.
  return exchangeXCode(
    { api: asker, encryptXLogin },
    {
      organizationId,
      oauth2CredentialId: credentialId,
      clientId: xClientId,
      provider: "OAUTH2_PROVIDER_X",
      authCode: code,
      codeVerifier: verifier,
      redirectUri,
      nonce: sessionKeyNonce(key.publicKey),
      bearerTokenTargetPublicKey: generateP256KeyPair().publicKeyUncompressed,
    }
  );
}

/** "done: …" or "refused: …" for one attested request. */
async function tried(run: () => Promise<string>): Promise<string> {
  try {
    return `done: ${await run()}`;
  } catch (error) {
    return `refused: ${why(error)}`;
  }
}

/** Bench's session profile in the test organization: by id from the settings, else by name and scope. */
async function benchProfileId(): Promise<string> {
  const { sessionProfiles } = await parent.getSessionProfiles({
    organizationId,
  });
  const named = process.env.TURNKEY_SESSION_PROFILE_ID;
  const found = sessionProfiles.find((p) =>
    named
      ? p.sessionProfileId === named
      : p.sessionProfileName === SESSION_PROFILE_NAME &&
        p.scope === SESSION_PROFILE_SCOPE
  );
  return found?.sessionProfileId ?? "";
}

async function main() {
  const profile = await benchProfileId();
  line(
    "",
    profile
      ? `Bench's profile found`
      : "no Bench profile here: L's session and N's login are skipped"
  );

  // The token, bound to K by its nonce.
  const K = generateP256KeyPair();
  const token = await xLoginToken(K, parent, "The X login for A1-A5");
  line("", "the parent key got a token for K from oauth2Authenticate");

  // The member's sub-organization: a scratch one with that X login, or the X account's own.
  let sub: { id: string; userId: string; wallet: Address; walletId: string };
  if (flags.has("--existing")) {
    const { organizationIds } = await parent.getSubOrgIds({
      organizationId,
      filterType: "OIDC_TOKEN",
      filterValue: token,
    });
    if (organizationIds.length !== 1)
      throw new Error(
        `the X account has ${organizationIds.length} sub-organizations here`
      );
    const id = organizationIds[0];
    const { users } = await parent.getUsers({ organizationId: id });
    const { wallets } = await parent.getWallets({ organizationId: id });
    const { accounts } = await parent.getWalletAccounts({
      organizationId: id,
      walletId: wallets[0].walletId,
    });
    sub = {
      id,
      userId: users[0].userId,
      wallet: address(
        accounts.find((a) => a.addressFormat === "ADDRESS_FORMAT_SOLANA")!
          .address
      ),
      walletId: wallets[0].walletId,
    };
    line("", "running in the X account's own sub-organization (--existing)");
  } else {
    try {
      sub = await scratchSubOrganization("attested", token);
    } catch (error) {
      line(
        "",
        `Turnkey refused a scratch sub-organization with this X login: ${why(error)}; --existing runs in the X account's own`
      );
      throw error;
    }
  }

  // A1-A5: the attested stamp.
  const attested = stampedClient(sub.id, attestedStamper(K, token));
  const results: Record<string, string> = {};
  results.A1 = await tried(async () => {
    const { wallets } = await attested.getWallets({ organizationId: sub.id });
    return `${wallets.length} wallet(s) read`;
  });
  if (flags.has("--with-signing"))
    results.A2 = await signs(
      attested,
      sub.id,
      sub.wallet,
      memoTransaction(sub.wallet, "round3 attested check")
    );
  const L = generateP256KeyPair();
  results.A3 = await tried(async () => {
    const made = (await attested.stampLogin({
      organizationId: sub.id,
      publicKey: L.publicKey,
      expirationSeconds: "900",
      invalidateExisting: false,
    })) as { session?: string };
    return made.session
      ? "a session without a profile was made"
      : "no session came back";
  });
  const M = generateP256KeyPair();
  results.A4 = await tried(async () => {
    await attested.createApiKeys({
      organizationId: sub.id,
      userId: sub.userId,
      apiKeys: [
        {
          apiKeyName: "round3 attested check",
          publicKey: M.publicKey,
          curveType: "API_KEY_CURVE_P256",
          expirationSeconds: "3600",
        },
      ],
    });
    return "an API key was made for the root user";
  });
  const target = generateP256KeyPair();
  results.A5 = await tried(async () => {
    const exported = (await attested.exportWallet({
      organizationId: sub.id,
      walletId: sub.walletId,
      targetPublicKey: target.publicKeyUncompressed,
    })) as { exportBundle?: string };
    return exported.exportBundle
      ? "an export bundle came back (not opened)"
      : "no bundle";
  });
  for (const [step, outcome] of Object.entries(results)) line(step, outcome);
  const through = ["A3", "A4", "A5"].filter((step) =>
    results[step]?.startsWith("done")
  );
  if (through.length > 0)
    settled.push(
      `N01-X1 confirmed: an attested stamp did ${through.join(", ")} in a member's sub-organization with no oauthLogin and no profile. An issue for Turnkey: ask them to switch attested stamps off for Bench's member organizations, or limit them to logins.`
    );
  else if (results.A1?.startsWith("done"))
    settled.push(
      "An attested stamp reads a member's wallets, but was refused an export, an API key and a login without the profile."
    );
  else
    settled.push(
      "Turnkey refused every attested stamp here: N01-X1's path is closed on this organization."
    );
  if (results.A2 && overQuota(results.A2))
    line("A2", "the signing quota is used up: A2 says nothing");

  // L: what Turnkey lists, and what Bench's drift check says of it.
  const listing = async () =>
    (await parent.getUsers({ organizationId: sub.id })).users[0];
  const verdict = (key: unknown) => {
    try {
      assertOnlyBenchCredentials(
        [{ oauthProviders: [{}], apiKeys: [key as never] }],
        { maxLiveKeys: 1, sessionProfileId: profile || "none" }
      );
      return "Bench's drift check passes it";
    } catch (error) {
      return `Bench's drift check refuses it: ${why(error)}`;
    }
  };
  const describeKey = (
    user: Awaited<ReturnType<typeof listing>>,
    publicKey: string,
    what: string
  ) => {
    const key = user.apiKeys.find((k) => k.credential.publicKey === publicKey);
    if (!key) return `${what}: not listed`;
    const listed = key.credential as {
      type: string;
      sessionProfileId?: string;
    };
    return `${what}: credential ${listed.type}, ${listed.sessionProfileId ? (listed.sessionProfileId === profile ? "under Bench's profile" : "under another profile") : "no profile named"}, lasts ${key.expirationSeconds ?? "forever"} s; ${verdict(key)}`;
  };
  {
    const user = await listing();
    line("L", describeKey(user, L.publicKey, "A3's login key"));
    line("L", describeKey(user, M.publicKey, "A4's API key"));
  }
  if (profile) {
    const login = await tried(async () => {
      await parent.oauthLogin({
        organizationId: sub.id,
        oidcToken: token,
        publicKey: K.publicKey,
        expirationSeconds: "900",
        invalidateExisting: true,
        sessionProfileId: profile,
      });
      return "Bench's kind of session was made";
    });
    line(
      "L",
      `oauthLogin with Bench's profile and invalidateExisting: ${login}`
    );
    if (login.startsWith("done")) {
      const user = await listing();
      const bench = describeKey(user, K.publicKey, "Bench's session key");
      line("L", bench);
      if (!bench.includes("under Bench's profile") || !bench.includes("passes"))
        settled.push(
          "N-18's rule would refuse Bench's own sessions: Turnkey doesn't list the profile on a login's key as Bench's drift check needs. Hold N-18's change until this is understood."
        );
      else
        settled.push(
          "N-18's rule holds on a live organization: Bench's session is listed as a login under its profile, and only it passes."
        );
      for (const [what, key] of [
        ["A3's login key", L],
        ["A4's API key", M],
      ] as const) {
        const after = await tried(async () => {
          await client(sub.id, key).getWhoami({ organizationId: sub.id });
          return "still works";
        });
        line(
          "L",
          `after that login, ${what} ${after.startsWith("done") ? "still works" : "no longer works"}`
        );
      }
    }
  }

  // W: the watcher's reading of what was done here.
  {
    const { activities } = await parent.getActivities({
      organizationId: sub.id,
    });
    for (const activity of activities.slice(0, 20)) {
      const read = activityOfDelivery(activity);
      const finding = read
        ? classifyActivity(read, {
            parentOrganizationId: organizationId,
            sessionProfileId: profile,
          })
        : null;
      line(
        "W",
        `${activity.type} ${activity.status}: ${finding ? (finding.kind === "alert" ? `alert: ${finding.what}` : finding.kind) : "unreadable"}${read?.sessionProfileId !== undefined ? ` (a login naming ${read.sessionProfileId ? (read.sessionProfileId === profile ? "Bench's profile" : "another profile") : "no profile"})` : ""}`
      );
    }
  }

  // N: a non-root parent user, allowed only Bench's kind of login.
  if (flags.has("--narrow")) {
    if (!profile) throw new Error("--narrow needs Bench's profile here");
    const N = generateP256KeyPair();
    const { userIds } = (await parent.createUsers({
      organizationId,
      users: [
        {
          userName: "round3 narrow check",
          apiKeys: [
            {
              apiKeyName: "round3 narrow check",
              publicKey: N.publicKey,
              curveType: "API_KEY_CURVE_P256",
              expirationSeconds: "3600",
            },
          ],
          authenticators: [],
          oauthProviders: [],
          userTags: [],
        },
      ],
    })) as { userIds: string[] };
    cleanups.push(async () => {
      await parent.deleteUsers({ organizationId, userIds });
    });
    const consensus = `approvers.any(user, user.id == '${userIds[0]}')`;
    for (const [name, condition] of [
      [
        "round3 narrow: the X exchange",
        "activity.type in ['ACTIVITY_TYPE_INIT_OAUTH2_AUTHENTICATE', 'ACTIVITY_TYPE_OAUTH2_AUTHENTICATE_V2']",
      ],
      [
        "round3 narrow: logins under Bench's profile",
        `activity.type == 'ACTIVITY_TYPE_OAUTH_LOGIN' && activity.params.session_profile_id == '${profile}'`,
      ],
    ] as const) {
      const made = (await parent.createPolicy({
        organizationId,
        policyName: name,
        effect: "EFFECT_ALLOW",
        condition,
        consensus,
        notes: "Bench's round-3 attested-stamp check; deleted at the end",
      })) as { policyId: string };
      cleanups.push(async () => {
        await parent.deletePolicy({ organizationId, policyId: made.policyId });
      });
    }
    const narrow = client(organizationId, N);
    // A non-root user without a read policy reading a member's record: what
    // the scripts' own key needs for the drift sweep and the opener's check.
    const reads = await tried(async () => {
      const { users } = await narrow.getUsers({ organizationId: sub.id });
      return `${users.length} user(s) read in a member's sub-organization`;
    });
    line("N0", `a non-root parent user, no read policy: ${reads}`);
    settled.push(
      reads.startsWith("done")
        ? "A non-root user of the parent reads members' records without a policy (N0): the scripts' own key can be such a user."
        : "A non-root user of the parent can't read members' records without a policy (N0): the scripts' key needs a read policy."
    );
    const K2 = generateP256KeyPair();
    const token2 = await xLoginToken(
      K2,
      narrow,
      "The X login for N (the narrow user)"
    );
    line("N", "the narrow user got a token for K2 from oauth2Authenticate");
    const attested2 = stampedClient(sub.id, attestedStamper(K2, token2));
    const exported = await tried(async () => {
      const bundle = (await attested2.exportWallet({
        organizationId: sub.id,
        walletId: sub.walletId,
        targetPublicKey: generateP256KeyPair().publicKeyUncompressed,
      })) as { exportBundle?: string };
      return bundle.exportBundle
        ? "an export bundle came back (not opened)"
        : "no bundle";
    });
    line("N", `its token's attested stamp, an export: ${exported}`);
    const without = await tried(async () => {
      await narrow.oauthLogin({
        organizationId: sub.id,
        oidcToken: token2,
        publicKey: K2.publicKey,
        expirationSeconds: "900",
        invalidateExisting: false,
      });
      return "a login without the profile was made";
    });
    line("N", `its OAUTH_LOGIN without the profile: ${without}`);
    const withProfile = await tried(async () => {
      await narrow.oauthLogin({
        organizationId: sub.id,
        oidcToken: token2,
        publicKey: K2.publicKey,
        expirationSeconds: "900",
        invalidateExisting: false,
        sessionProfileId: profile,
      });
      return "a login under Bench's profile was made";
    });
    line("N", `its OAUTH_LOGIN under Bench's profile: ${withProfile}`);
    if (exported.startsWith("done"))
      settled.push(
        "A narrow parent user doesn't close R-H-07: it still gets a token whose attested stamp exports the wallet (N)."
      );
    if (without.startsWith("done"))
      settled.push(
        "The narrow user's policy didn't hold: it logged in without Bench's profile (N)."
      );
    else if (withProfile.startsWith("done"))
      settled.push(
        "The narrow user's policy holds for logins: only Bench's profile (N)."
      );
  }
}

main()
  .catch((error: unknown) => {
    console.error(`stopped: ${why(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const cleanup of cleanups.reverse())
      await cleanup().catch((error: unknown) =>
        console.log(`note: a clean-up failed: ${why(error)}`)
      );
    const count = scratchCount();
    await deleteScratch();
    console.log(`deleted ${count} scratch sub-organization(s)`);
    console.log("");
    console.log("What this settles:");
    for (const text of settled.length > 0
      ? settled
      : ["Nothing decisive: read the lines above."])
      console.log(`- ${text}`);
  });
