/**
 * The fake Turnkey organization behaves like Turnkey where Bench relies on it:
 * the X login (code, PKCE, redirect, one use; the bearer token encrypted to the
 * server's key), Turnkey's nonce rule in `oauthLogin`, session tokens Bench's
 * server can verify, stamps checked against registered session keys, and
 * `sign_transaction` adding only the wallet's signature.
 */
import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  getPublicKeyFromAddress,
  type Address,
  type Instruction,
} from "@solana/kit";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { generateP256KeyPair } from "@turnkey/crypto";
import { TEST_APP_ORIGIN } from "./test-env";
import { FAKE_SESSION_PROFILE_ID, serverEnv } from "./env";
import {
  FAKE_X_CLIENT_ID,
  fakeTurnkeyServer,
  fakeTurnkeySessionsFile,
  fakeTurnkeyWalletDetails,
  fakeWalletAddress,
  fakeXAuthorizationCode,
  fakeXUserId,
  handleFakeTurnkeyRequest,
  registerFakeTurnkeyAccounts,
  resetFakeTurnkey,
  sealFakeTurnkeyWallet,
} from "./fake-turnkey.dev";
import { sealDevWallet } from "./dev-wallets.dev";
import { checkWalletWithTurnkey, WalletMismatchError } from "./turnkey-wallet";
import { openWallet, walletLookupHash } from "./wallet-crypto";
import { profileDifferences } from "./session-profile";
import type { XLoginBundle } from "./turnkey-server";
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

describe("a signing-only session (Bench's session profile)", () => {
  test("reads and signs, nothing else: not even deleting its own key (since 2026-11-27)", async () => {
    const lena = await signIn("lena");
    const body = { organizationId: lena.organizationId };
    expect(
      (await stamped("public/v1/query/list_wallets", lena.key, body)).status
    ).toBe(200);
    for (const path of [
      "public/v1/submit/stamp_login",
      "public/v1/submit/create_api_keys",
      "public/v1/submit/create_authenticators",
      "public/v1/submit/export_wallet",
    ]) {
      const refused = await stamped(path, lena.key, body);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(await refused.text()).toContain("doesn't allow");
    }
    const listed = (await (
      await stamped("public/v1/query/get_api_keys", lena.key, body)
    ).json()) as {
      apiKeys: {
        apiKeyId: string;
        expirationSeconds: string;
        credential: { publicKey: string };
      }[];
    };
    const own = listed.apiKeys.find(
      (key) => key.credential.publicKey === lena.key.publicKey
    );
    expect(Number(own?.expirationSeconds)).toBeGreaterThan(0);
    const deleted = await stamped(
      "public/v1/submit/delete_api_keys",
      lena.key,
      {
        ...body,
        parameters: { userId: "any", apiKeyIds: [own!.apiKeyId] },
      }
    );
    expect(deleted.status).toBe(403);
    expect(await deleted.text()).toContain("doesn't allow");
    // The session still works: it ends at the next sign-in, or its expiry.
    expect(
      (await stamped("public/v1/query/list_wallets", lena.key, body)).status
    ).toBe(200);
  });

  test("signs no transaction that starts by advancing a durable nonce (the audit's finding S001)", async () => {
    const lena = await signIn("lena");
    const wallet = await fakeWalletAddress(fakeXUserId("lena"));
    const payer = await getAddressFromPublicKey(
      (await generateKeyPair()).publicKey
    );
    const system = address("11111111111111111111111111111111");
    const advance = (extra: number[] = []): Instruction => ({
      programAddress: system,
      accounts: [
        {
          address: address("Nonce11111111111111111111111111111111111111"),
          role: AccountRole.WRITABLE,
        },
        {
          address: address("SysvarRecentB1ockHashes11111111111111111111"),
          role: AccountRole.READONLY,
        },
        { address: wallet, role: AccountRole.READONLY_SIGNER },
      ],
      data: Uint8Array.of(4, 0, 0, 0, ...extra),
    });
    const transfer: Instruction = {
      programAddress: system,
      accounts: [
        { address: wallet, role: AccountRole.WRITABLE_SIGNER },
        { address: payer, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0),
    };
    const wire = (instructions: Instruction[], feePayer: Address = payer) =>
      new Uint8Array(
        getTransactionEncoder().encode(
          compileTransaction(
            pipe(
              createTransactionMessage({ version: 1 }),
              (m) => setTransactionMessageFeePayer(feePayer, m),
              (m) =>
                setTransactionMessageLifetimeUsingBlockhash(
                  {
                    blockhash: blockhash("11111111111111111111111111111111"),
                    lastValidBlockHeight: 0n,
                  },
                  m
                ),
              (m) => appendTransactionMessageInstructions(instructions, m)
            )
          )
        )
      );
    const sign = (bytes: Uint8Array) =>
      stamped("public/v1/submit/sign_transaction", lena.key, {
        type: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2",
        timestampMs: String(Date.now()),
        organizationId: lena.organizationId,
        parameters: {
          signWith: wallet,
          unsignedTransaction: bytesToHex(bytes),
          type: "TRANSACTION_TYPE_SOLANA",
        },
      });
    for (const refused of [
      wire([advance(), transfer]),
      wire([advance([0xff]), transfer]),
    ]) {
      const response = await sign(refused);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("durable nonce");
    }
    // The same instructions in another order, or no advance at all: signed.
    for (const signed of [wire([transfer, advance()]), wire([transfer])])
      expect((await sign(signed)).status).toBe(200);
  });
});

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

  test("an exchange's key works once, for 5 minutes, for Bench's own login: anything else is refused in Turnkey's words", async () => {
    const credential = {
      organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
      oauth2CredentialId: serverEnv.TURNKEY_X_OAUTH2_CREDENTIAL_ID,
    };
    const encryptionSuite = "TRANSPORT_ENCRYPTION_SUITE_ENCLAVE_ENCRYPT_V2";
    const newKey = async () =>
      (
        await turnkey.api.initOauth2Authenticate({
          ...credential,
          encryptionSuite,
        })
      ).enclaveTargetMessage;
    /** One exchange of a new X code: `change` in the login, `key` for a new one, `message` for the encrypted one. */
    const exchange = async (
      change: Partial<XLoginBundle> = {},
      key?: string,
      message?: string
    ) => {
      const pkce = pkcePair();
      const encrypted = await turnkey.encryptXLogin(
        {
          ...credential,
          clientId: FAKE_X_CLIENT_ID,
          provider: "OAUTH2_PROVIDER_X",
          authCode: xCode("lena", pkce.challenge),
          codeVerifier: pkce.verifier,
          redirectUri: serverEnv.X_REDIRECT_URI,
          nonce: sessionKeyNonce(testSessionKey().publicKey),
          bearerTokenTargetPublicKey:
            generateP256KeyPair().publicKeyUncompressed,
          ...change,
        },
        key ?? (await newKey())
      );
      return turnkey.api.oauth2Authenticate({
        ...credential,
        ...encrypted,
        ...(message ? { encryptedMessage: message } : {}),
      });
    };

    const once = await newKey();
    expect((await exchange({}, once)).oidcToken).toEqual(expect.any(String));
    await expect(exchange({}, once)).rejects.toThrow("internal server error");

    const old = await newKey();
    setSystemTime(new Date(Date.now() + 5 * 60_000));
    try {
      await expect(exchange({}, old)).rejects.toThrow(
        "ingress target has expired"
      );
      // A new one works on.
      await exchange();
    } finally {
      setSystemTime();
    }

    for (const [change, words] of [
      [{ clientId: "another-app" }, "credential configuration mismatch"],
      [{ provider: "OAUTH2_PROVIDER_DISCORD" }, "configuration mismatch"],
      [{ nonce: "not-a-hash" }, "invalid OAuth nonce"],
      [{ codeVerifier: "short" }, "invalid OAuth PKCE verifier"],
      [{ oauth2CredentialId: "another-credential" }, "failed to decrypt"],
    ] as const)
      await expect(exchange(change)).rejects.toThrow(words);
    await expect(
      exchange({}, undefined, '{"encappedPublic":"00","ciphertext":"00"}')
    ).rejects.toThrow("failed to decrypt");

    // No key for another organization or another X app.
    for (const another of [
      { organizationId: "another" },
      { oauth2CredentialId: "another" },
    ])
      await expect(
        turnkey.api.initOauth2Authenticate({
          ...credential,
          ...another,
          encryptionSuite,
        })
      ).rejects.toThrow("Unknown organization or OAuth 2.0 credential");
  });
});

describe("oauthLogin: Turnkey's nonce rule and session tokens", () => {
  test("the parent organization lists Bench's profile under the fake's id, as a sign-in checks before its first login", async () => {
    const { sessionProfiles } = await turnkey.api.getSessionProfiles({
      organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
    });
    expect(
      profileDifferences(sessionProfiles, FAKE_SESSION_PROFILE_ID)
    ).toEqual([]);
    await expect(
      turnkey.api.getSessionProfiles({ organizationId: "another" })
    ).rejects.toThrow("Unknown organization");
  });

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
      // Signing only: the session is made under Bench's profile (session-profile.ts).
      session_type: "bench-signing-v3",
      session_profile_id: FAKE_SESSION_PROFILE_ID,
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

  test("sessions saved to a file come back after a restart; expired or malformed entries don't", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-fake-sessions-"));
    try {
      const file = join(dir, "sessions.json");
      const lena = await signIn("lena");
      const body = { organizationId: lena.organizationId };
      fakeTurnkeySessionsFile.save(file);

      // A restart: everything in memory is gone, so the browser's key is refused.
      resetFakeTurnkey();
      expect(
        (await stamped("public/v1/query/list_wallets", lena.key, body)).status
      ).toBe(401);

      fakeTurnkeySessionsFile.load(file);
      expect(
        (await stamped("public/v1/query/list_wallets", lena.key, body)).status
      ).toBe(200);

      // An expired entry, one whose ids don't belong together, and junk add nothing.
      const saved = JSON.parse(readFileSync(file, "utf8")) as {
        sessions: [string, Record<string, unknown>][];
      };
      const [[publicKey, session]] = saved.sessions;
      const mira = await signIn("mira");
      writeFileSync(
        file,
        JSON.stringify({
          sessions: [
            [publicKey, { ...session, expiresAt: Date.now() - 1 }],
            [mira.key.publicKey, { ...session, xUserId: fakeXUserId("mira") }],
            ["not a key", session],
            "junk",
          ],
        })
      );
      resetFakeTurnkey();
      fakeTurnkeySessionsFile.load(file);
      expect(
        (await stamped("public/v1/query/list_wallets", lena.key, body)).status
      ).toBe(401);
      expect(
        (
          await stamped("public/v1/query/list_wallets", mira.key, {
            organizationId: mira.organizationId,
          })
        ).status
      ).toBe(401);

      // A file that isn't JSON, or isn't there, is no error.
      writeFileSync(file, "{ not json");
      expect(() => fakeTurnkeySessionsFile.load(file)).not.toThrow();
      expect(() =>
        fakeTurnkeySessionsFile.load(join(dir, "missing.json"))
      ).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

describe("the check before opening a token, without a sign-in", () => {
  const lena = fakeXUserId("lena");
  const mira = fakeXUserId("mira");
  const check = (
    xUserId: string,
    wallet: Awaited<ReturnType<typeof fakeTurnkeyWalletDetails>>
  ) => checkWalletWithTurnkey(turnkey.api, { xUserId, wallet });

  test("a generated member passes once the fake knows the X account", async () => {
    const wallet = await fakeTurnkeyWalletDetails(lena);
    await expect(check(lena, wallet)).rejects.toBeInstanceOf(
      WalletMismatchError
    );
    registerFakeTurnkeyAccounts([lena]);
    await check(lena, wallet);
  });

  test("a member seen at sign-in is known without registering", async () => {
    await signIn("lena");
    await check(lena, await fakeTurnkeyWalletDetails(lena));
  });

  test("a database pairing a member with another member's wallet is caught", async () => {
    registerFakeTurnkeyAccounts([lena, mira]);
    const lenas = await fakeTurnkeyWalletDetails(lena);
    const miras = await fakeTurnkeyWalletDetails(mira);
    for (const wallet of [
      miras,
      { ...lenas, walletAddress: miras.walletAddress },
      { ...lenas, turnkeyWalletId: miras.turnkeyWalletId },
      { ...lenas, turnkeySubOrganizationId: miras.turnkeySubOrganizationId },
    ]) {
      await expect(check(lena, wallet)).rejects.toBeInstanceOf(
        WalletMismatchError
      );
    }
  });

  test("a dev member's wallet isn't in the fake organization, even when its X id is registered", async () => {
    const dev = "dev_lena";
    registerFakeTurnkeyAccounts([dev]);
    const sealed = await sealDevWallet(dev);
    await expect(
      check(dev, openWallet(dev, sealed.walletCiphertext))
    ).rejects.toBeInstanceOf(WalletMismatchError);
  });

  test("sealFakeTurnkeyWallet seals the fake's own record, as sign-up seals a real wallet", async () => {
    const sealed = await sealFakeTurnkeyWallet(lena);
    const details = await fakeTurnkeyWalletDetails(lena);
    expect(openWallet(lena, sealed.walletCiphertext)).toEqual(details);
    expect(sealed.walletLookupHash).toBe(
      walletLookupHash(details.walletAddress)
    );
    expect(details.walletAddress).toBe(await fakeWalletAddress(lena));
    // Bound to the X account: another member's row can't open it.
    expect(() => openWallet(mira, sealed.walletCiphertext)).toThrow();
  });

  test("the reads answer like Turnkey's, from the X id alone", async () => {
    registerFakeTurnkeyAccounts([lena]);
    const wallet = await fakeTurnkeyWalletDetails(lena);
    const byAddress = (
      filterValue: string,
      organizationId: string = serverEnv.TURNKEY_ORGANIZATION_ID
    ) =>
      turnkey.api.getSubOrgIds({
        organizationId,
        filterType: "WALLET_ACCOUNT_ADDRESS",
        filterValue,
      });

    expect((await byAddress(wallet.walletAddress)).organizationIds).toEqual([
      wallet.turnkeySubOrganizationId,
    ]);
    expect(
      (await byAddress(await fakeWalletAddress(mira))).organizationIds
    ).toEqual([]);
    await expect(
      byAddress(wallet.walletAddress, "another-organization")
    ).rejects.toThrow("Unknown organization");
    await expect(
      turnkey.api.getSubOrgIds({
        organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
        filterType: "EMAIL",
        filterValue: "lena@example.com",
      })
    ).rejects.toThrow("OIDC token or wallet address only");

    const { users } = await turnkey.api.getUsers({
      organizationId: wallet.turnkeySubOrganizationId,
    });
    expect(users).toHaveLength(1);
    expect(users[0].oauthProviders).toHaveLength(1);
    expect(users[0].oauthProviders[0]).toMatchObject({
      providerName: "X",
      subject: lena,
    });

    const { accounts } = await turnkey.api.getWalletAccounts({
      organizationId: wallet.turnkeySubOrganizationId,
    });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      address: wallet.walletAddress,
      walletId: wallet.turnkeyWalletId,
      addressFormat: "ADDRESS_FORMAT_SOLANA",
    });
  });

  test("resetting forgets registered accounts; ids must be real strings", async () => {
    registerFakeTurnkeyAccounts([lena]);
    resetFakeTurnkey();
    await expect(
      check(lena, await fakeTurnkeyWalletDetails(lena))
    ).rejects.toBeInstanceOf(WalletMismatchError);
    expect(() => registerFakeTurnkeyAccounts([""])).toThrow(
      "Not an X account id"
    );
  });
});
