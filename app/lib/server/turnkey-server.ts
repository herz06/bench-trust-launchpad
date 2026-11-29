import "server-only";
import { verifySessionJwtSignature } from "@turnkey/crypto";
import { Turnkey, type TurnkeyApiClient } from "@turnkey/sdk-server";
import { z } from "zod";
import { serverEnv } from "./env";
import { loadTurnkeyApiKey } from "./turnkey-api-key";
import { serverTurnkeyThrottle, type TurnkeyLane } from "./turnkey-throttle";

/**
 * Turnkey as Bench's server uses it: the X login through Turnkey's OAuth 2.0
 * proxy, each member's sub-organization and wallet, and the signing session
 * for the member's browser. Bench's server never signs for a member.
 *
 * Asked with this process's API key (turnkey-api-key.ts; the verification
 * round's R-H-07): the server's in Next's server, the scripts' in a job or
 * script, each loaded from its file and checked once per process.
 */

/** The Turnkey API calls the server makes, with the parent organization's API key. */
export type TurnkeyApi = Pick<
  TurnkeyApiClient,
  | "oauth2Authenticate"
  | "oauthLogin"
  | "getSubOrgIds"
  | "createSubOrganization"
  | "getUsers"
  | "getWallets"
  | "createWallet"
  | "getWalletAccounts"
  | "createWalletAccounts"
  /** Only scripts/bar-member.ts: a barred member's sessions, where Turnkey lets the parent key. */
  | "deleteApiKeys"
  /** Only turnkey-session.ts: Bench's session profile, read before a process's first login. */
  | "getSessionProfiles"
>;

/** The X account behind a sign-in, as X's API describes it. */
export type XProfile = {
  id: string;
  username: string;
  name?: string;
  profile_image_url?: string;
};

export type TurnkeyServer = {
  api: TurnkeyApi;
  /** Checks a session token's signature: Turnkey's notarizer key, or the fake organization's. */
  verifySessionSignature(token: string): Promise<boolean>;
  /** Reads the signed-in X account with the bearer token Turnkey's X login passed on. */
  fetchXProfile(bearerToken: string): Promise<XProfile>;
};

const xMeSchema = z.object({
  data: z.object({
    id: z.string().min(1),
    username: z.string().min(1),
    name: z.string().optional(),
    profile_image_url: z.string().optional(),
  }),
});

/** X's own API, as phase 1 reads the profile. */
async function fetchXProfileFromX(bearerToken: string): Promise<XProfile> {
  const response = await fetch(
    "https://api.twitter.com/2/users/me?user.fields=profile_image_url",
    {
      headers: { authorization: `Bearer ${bearerToken}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok) {
    throw new Error(`X profile request failed with status ${response.status}`);
  }
  return xMeSchema.parse(await response.json()).data;
}

let real: Promise<TurnkeyServer> | undefined;

function realTurnkeyServer(): Promise<TurnkeyServer> {
  real ??= loadTurnkeyApiKey()
    .then((key) => ({
      api: new Turnkey({
        apiBaseUrl: serverEnv.TURNKEY_API_URL,
        defaultOrganizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
        apiPublicKey: key.publicKey,
        apiPrivateKey: key.privateKey,
      }).apiClient(),
      verifySessionSignature: (token: string) =>
        verifySessionJwtSignature(token),
      fetchXProfile: fetchXProfileFromX,
    }))
    .catch((error: unknown) => {
      real = undefined; // a fixed setting works on the next call
      throw error;
    });
  return real;
}

/** The organization itself, unthrottled. */
async function organization(): Promise<TurnkeyServer> {
  if (process.env.NODE_ENV !== "production" && serverEnv.TURNKEY_FAKE) {
    const { fakeTurnkeyServer } = await import("./fake-turnkey.dev");
    return fakeTurnkeyServer();
  }
  return realTurnkeyServer();
}

/**
 * Turnkey for this server: the real organization, or in dev builds with
 * TURNKEY_FAKE=1 the fake one. Production builds replace NODE_ENV with
 * "production" and drop the fake's import (scripts/check-production-build.mjs
 * checks). Every call goes through the server's one throttle
 * (turnkey-throttle.ts), in `lane`: "sign-in" for a member signing in,
 * "job" (the default) for everything else, which waits for sign-ins.
 */
export async function turnkeyServer(
  lane: TurnkeyLane = "job"
): Promise<TurnkeyServer> {
  const server = await organization();
  return { ...server, api: serverTurnkeyThrottle.wrap(server.api, lane) };
}
