/**
 * The fake Turnkey organization behaves like Turnkey where Bench relies on it:
 * the X login (code, PKCE, redirect, one use; the bearer token encrypted to the
 * server's key), Turnkey's nonce rule in `oauthLogin`, session tokens Bench's
 * server can verify, stamps checked against registered session keys, and
 * `sign_transaction` adding only the wallet's signature.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  getTransactionDecoder,
  verifySignature,
  getPublicKeyFromAddress,
} from "@solana/kit";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { TEST_APP_ORIGIN } from "./test-env";
import { serverEnv } from "./env";
import {
  FAKE_X_CLIENT_ID,
  fakeTurnkeyServer,
  fakeWalletAddress,
  fakeXAuthorizationCode,
  fakeXUserId,
  handleFakeTurnkeyRequest,
  resetFakeTurnkey,
} from "./fake-turnkey.dev";
import { createBrowserSession } from "./turnkey-session";
import { completeXLogin, sessionKeyNonce } from "./x-oauth";
import { pkcePair, testSessionKey, type TestSessionKey } from "./test-turnkey";
import { pullKeyTransaction } from "../turnkey/test-transactions";

const turnkey = fakeTurnkeyServer();

function xCode(
  handle: string,
  challenge: string,
  redirectUri = serverEnv.X_REDIRECT_URI
) {
  return fakeXAuthorizationCode({
    handle,
    clientId: FAKE_X_CLIENT_ID,
    redirectUri,
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
  });
}

/** A complete fake X login for a handle, bound to a session key. */
async function xLogin(handle: string, key: TestSessionKey) {
  const pkce = pkcePair();
  return completeXLogin(turnkey, {
    code: xCode(handle, pkce.challenge),
    codeVerifier: pkce.verifier,
    publicKey: key.publicKey,
  });
}

async function signIn(handle: string, key = testSessionKey()) {
  const identity = await xLogin(handle, key);
  const [organizationId] = (
    await turnkey.api.getSubOrgIds({
      organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
      filterType: "OIDC_TOKEN",
      filterValue: identity.oidcToken,
    })
  ).organizationIds;
  const session = await createBrowserSession(turnkey, {
    organizationId,
    oidcToken: identity.oidcToken,
    publicKey: key.publicKey,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return { key, identity, organizationId, ...session };
}

function stamped(
  path: string,
  key: TestSessionKey,
  body: object,
  stampBody?: string
) {
  const text = JSON.stringify(body);
  return handleFakeTurnkeyRequest(
    path,
    new Request(`${TEST_APP_ORIGIN}/api/dev/turnkey/${path}`, {
      method: "POST",
      headers: { "x-stamp": key.stamp(stampBody ?? text) },
      body: text,
    })
  );
}

beforeEach(() => resetFakeTurnkey());

describe("the fake X login", () => {
  test("the code names the handle; the server reads the profile through the encrypted bearer token", async () => {
    const identity = await xLogin("lena", testSessionKey());
    expect(identity).toMatchObject({
      xUserId: fakeXUserId("lena"),
      handle: "lena",
      oidcToken: expect.any(String),
    });
  });

  test("codes work once, only with their PKCE verifier and their redirect", async () => {
    const key = testSessionKey();
    const pkce = pkcePair();
    const code = xCode("lena", pkce.challenge);
    await expect(
      completeXLogin(turnkey, {
        code,
        codeVerifier: pkcePair().verifier,
        publicKey: key.publicKey,
      })
    ).rejects.toThrow("PKCE");
    const fresh = xCode("lena", pkce.challenge);
    await completeXLogin(turnkey, {
      code: fresh,
      codeVerifier: pkce.verifier,
      publicKey: key.publicKey,
    });
    await expect(
      completeXLogin(turnkey, {
        code: fresh,
        codeVerifier: pkce.verifier,
        publicKey: key.publicKey,
      })
    ).rejects.toThrow("already used");
    expect(() =>
      xCode("lena", pkce.challenge, "https://evil.example/callback")
    ).toThrow("callback");
  });
});

describe("oauthLogin: Turnkey's nonce rule and session tokens", () => {
  test("the nonce is SHA-256 of the key's hex text (Turnkey's example pair)", () => {
    expect(
      sessionKeyNonce(
        "0394e549c71fa99dd5cf752fba623090be314949b74e4cdf7ca72031dd638e281a"
      )
    ).toBe("1663bba492a323085b13895634a3618792c4ec6896f3c34ef3c26396df22ef82");
  });

  test("only the key the X login named gets a session, and its token verifies", async () => {
    const named = testSessionKey();
    const identity = await xLogin("lena", named);
    const [organizationId] = (
      await turnkey.api.getSubOrgIds({
        organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
        filterType: "OIDC_TOKEN",
        filterValue: identity.oidcToken,
      })
    ).organizationIds;
    const other = testSessionKey();
    await expect(
      createBrowserSession(turnkey, {
        organizationId,
        oidcToken: identity.oidcToken,
        publicKey: other.publicKey,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).rejects.toThrow("nonce");

    const { sessionJwt, expiresAt } = await createBrowserSession(turnkey, {
      organizationId,
      oidcToken: identity.oidcToken,
      publicKey: named.publicKey,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(await turnkey.verifySessionSignature(sessionJwt)).toBe(true);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60 * 1000);
    // @turnkey/core reads the payload with atob: no base64url-only characters.
    const payload = sessionJwt.split(".")[1];
    expect(JSON.parse(atob(payload))).toMatchObject({
      public_key: named.publicKey,
      organization_id: organizationId,
      session_type: "SESSION_TYPE_READ_WRITE",
    });
    // A token changed by anyone else no longer verifies.
    const [header, , signature] = sessionJwt.split(".");
    const forged = btoa(
      JSON.stringify({ ...JSON.parse(atob(payload)), organization_id: "other" })
    ).replace(/=+$/, "");
    expect(
      await turnkey.verifySessionSignature(`${header}.${forged}.${signature}`)
    ).toBe(false);
  });

  test("another X account's token can't open this sub-organization", async () => {
    const lena = await signIn("lena");
    const key = testSessionKey();
    const mira = await xLogin("mira", key);
    await expect(
      createBrowserSession(turnkey, {
        organizationId: lena.organizationId,
        oidcToken: mira.oidcToken,
        publicKey: key.publicKey,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).rejects.toThrow("isn't for a user of this organization");
  });
});

describe("the browser API: stamps and signing", () => {
  test("a registered key lists its wallet; other keys, changed bodies and other organizations are refused", async () => {
    const lena = await signIn("lena");
    const wallet = await fakeWalletAddress(fakeXUserId("lena"));

    const listed = await stamped(
      "public/v1/query/list_wallet_accounts",
      lena.key,
      {
        organizationId: lena.organizationId,
        includeWalletDetails: true,
        paginationOptions: { limit: "100" },
      }
    );
    expect(listed.status).toBe(200);
    const { accounts } = (await listed.json()) as {
      accounts: {
        address: string;
        addressFormat: string;
        walletDetails: { walletId: string };
      }[];
    };
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      address: wallet,
      addressFormat: "ADDRESS_FORMAT_SOLANA",
    });
    expect(accounts[0].walletDetails.walletId).toBeTruthy();

    const wallets = await stamped("public/v1/query/list_wallets", lena.key, {
      organizationId: lena.organizationId,
    });
    expect(
      ((await wallets.json()) as { wallets: unknown[] }).wallets
    ).toHaveLength(1);

    const unregistered = await stamped(
      "public/v1/query/list_wallets",
      testSessionKey(),
      {
        organizationId: lena.organizationId,
      }
    );
    expect(unregistered.status).toBe(401);
    const changed = await stamped(
      "public/v1/query/list_wallets",
      lena.key,
      { organizationId: lena.organizationId },
      JSON.stringify({ organizationId: "something else" })
    );
    expect(changed.status).toBe(401);
    const mira = await signIn("mira");
    const otherOrg = await stamped("public/v1/query/list_wallets", lena.key, {
      organizationId: mira.organizationId,
    });
    expect(otherOrg.status).toBe(403);
  });

  test("a new sign-in ends the member's other session (one signing device)", async () => {
    const first = await signIn("lena");
    const second = await signIn("lena");
    const body = { organizationId: first.organizationId };
    expect(
      (await stamped("public/v1/query/list_wallets", first.key, body)).status
    ).toBe(401);
    expect(
      (await stamped("public/v1/query/list_wallets", second.key, body)).status
    ).toBe(200);
  });

  test("sign_transaction adds only the wallet's signature, and none where the wallet doesn't sign", async () => {
    const lena = await signIn("lena");
    const wallet = await fakeWalletAddress(fakeXUserId("lena"));
    const payer = await getAddressFromPublicKey(
      (await generateKeyPair()).publicKey
    );

    async function sign(bytes: Uint8Array, signWith: string = wallet) {
      const response = await stamped(
        "public/v1/submit/sign_transaction",
        lena.key,
        {
          type: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2",
          timestampMs: String(Date.now()),
          organizationId: lena.organizationId,
          parameters: {
            signWith,
            unsignedTransaction: bytesToHex(bytes),
            type: "TRANSACTION_TYPE_SOLANA",
          },
        }
      );
      return response;
    }

    const register = await pullKeyTransaction("register", wallet, payer);
    const response = await sign(register);
    expect(response.status).toBe(200);
    const { activity } = (await response.json()) as {
      activity: {
        status: string;
        result: { signTransactionResult: { signedTransaction: string } };
      };
    };
    expect(activity.status).toBe("ACTIVITY_STATUS_COMPLETED");
    const signedBytes = hexToBytes(
      activity.result.signTransactionResult.signedTransaction
    );
    const before = getTransactionDecoder().decode(register);
    const after = getTransactionDecoder().decode(signedBytes);
    expect(after.messageBytes).toEqual(before.messageBytes);
    expect(after.signatures[payer]).toBeNull();
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(wallet),
        after.signatures[wallet]!,
        after.messageBytes
      )
    ).toBe(true);
    // Everything except the wallet's 64 bytes is as sent.
    expect(signedBytes.length).toBe(register.length);
    const differing = signedBytes.reduce(
      (count, byte, i) => count + (byte === register[i] ? 0 : 1),
      0
    );
    expect(differing).toBeLessThanOrEqual(64);

    // Cancelling a recovery: the wallet isn't a signer, so nothing is added.
    const cancel = await pullKeyTransaction("cancel", wallet, payer);
    const unchanged = (await (await sign(cancel)).json()) as {
      activity: {
        result: { signTransactionResult: { signedTransaction: string } };
      };
    };
    expect(
      unchanged.activity.result.signTransactionResult.signedTransaction
    ).toBe(bytesToHex(cancel));

    // Another organization's wallet can't be named.
    const mira = await fakeWalletAddress(fakeXUserId("mira"));
    expect((await sign(register, mira)).status).toBe(400);
  });
});
