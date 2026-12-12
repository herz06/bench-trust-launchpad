import "server-only";
import {
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  randomUUID,
  sign as nodeSign,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encryptOauth2ToBundle,
  generateP256KeyPair,
  hpkeDecrypt,
  hpkeEncrypt,
  oauth2AuthenticatePurposeBinding,
  verifySessionJwtSignature,
  verifyStampSignature,
} from "@turnkey/crypto";
import {
  createKeyPairFromPrivateKeyBytes,
  createSignerFromKeyPair,
  getAddressFromPublicKey,
  getBase58Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import {
  FAKE_SESSION_PROFILE_ID,
  FAKE_TURNKEY_ORGANIZATION_ID,
  FAKE_X_CLIENT_ID,
  FAKE_X_CREDENTIAL_ID,
  serverEnv,
} from "./env";
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
  sessionScopeRefuses,
} from "./session-profile";
import type { TurnkeyApi, TurnkeyServer, XProfile } from "./turnkey-server";
import {
  sealWallet,
  type SealedWallet,
  type WalletDetails,
} from "./wallet-crypto";

/**
 * The fake Turnkey organization and fake X login (dev builds with
 * TURNKEY_FAKE=1 only; this file is `*.dev.ts`). It stands in for Bench's real
 * Turnkey organization, which is used only at go-live, so the whole sign-in
 * and browser signing run locally with the real `@turnkey/core` library:
 *
 * - Bench's server calls it in-process, as `TurnkeyServer` (turnkey-server.ts):
 *   the X login in Turnkey's two steps (`initOauth2Authenticate` hands out a
 *   signed key for one exchange, `oauth2Authenticate` takes the login
 *   encrypted to it, and gives the X bearer token HPKE-encrypted to the
 *   server's key, all as Turnkey does), sub-organization and wallet lookups,
 *   the session profiles (Bench's own, under the fake's id), and
 *   `oauthLogin`, which enforces Turnkey's nonce rule and returns a session
 *   token signed with the fake's own notarizer key.
 * - The browser calls it over HTTP, at /api/dev/turnkey/... (the routes
 *   `@turnkey/core` uses to list wallets and sign), with stamps checked against
 *   the session keys `oauthLogin` registered.
 * - X itself is a dev page (/dev/fake-x) where you pick a handle.
 *
 * Every X account already has its sub-organization and one Solana wallet,
 * derived from the X account id, so they survive restarts. Session keys live
 * in memory; under `next dev` they are also kept in a file in the system's
 * temp folder (`bench-fake-turnkey-sessions.json`), so restarting the dev
 * server doesn't take every browser's signing away, as it did until
 * 2026-11-14 (a buy failed with "Your wallet didn't sign"). Delete the file
 * to end every session. Anyone can rebuild these wallets' keys, so they must
 * never hold anything of value.
 *
 * Lookups by sub-organization or wallet address (the check before Bench opens
 * a token, without a sign-in) answer for the X accounts the fake knows: those
 * seen at sign-in, plus those dev tooling registers with
 * registerFakeTurnkeyAccounts. What it answers is still derived from the X id
 * alone, never read from Bench's database, so a wrong wallet there is caught
 * as it would be by the real organization.
 */

/** The HMAC key everything here derives from, and the marker scripts/check-production-build.mjs looks for. */
export const FAKE_TURNKEY_KEY = "bench-fake-turnkey-v1";
export { FAKE_X_CLIENT_ID };
const FAKE_ISSUER = "https://fake-turnkey.bench.invalid";
const WALLET_NAME = "Bench Wallet";
const READ_WRITE = "SESSION_TYPE_READ_WRITE";

function assertFake() {
  if (process.env.NODE_ENV === "production" || !serverEnv.TURNKEY_FAKE) {
    throw new Error(
      "The fake Turnkey organization needs TURNKEY_FAKE=1 in a dev build"
    );
  }
}

// ---------------------------------------------------------------- derived identities

const hmac = (label: string) =>
  createHmac("sha256", FAKE_TURNKEY_KEY).update(label).digest();
const hexId = (label: string) => hmac(label).toString("hex").slice(0, 24);

/** The fake X account id for a handle. */
export const fakeXUserId = (handle: string) => `fake_${handle.toLowerCase()}`;
const subOrganizationId = (xUserId: string) =>
  `fake-suborg-${hexId(`suborg:${xUserId}`)}`;
const userIdFor = (xUserId: string) => `fake-user-${hexId(`user:${xUserId}`)}`;
const walletIdFor = (xUserId: string) =>
  `fake-wallet-${hexId(`wallet:${xUserId}`)}`;
const accountIdFor = (xUserId: string) =>
  `fake-account-${hexId(`account:${xUserId}`)}`;
const providerIdFor = (xUserId: string) =>
  `fake-oauth-${hexId(`oauth:${xUserId}`)}`;

async function walletKeys(xUserId: string) {
  const keyPair = await createKeyPairFromPrivateKeyBytes(
    new Uint8Array(hmac(`wallet-key:${xUserId}`))
  );
  return { keyPair, address: await getAddressFromPublicKey(keyPair.publicKey) };
}

/** Wallet addresses by X account id: derived, so they can be cached forever. */
const addresses = new Map<string, Address>();

/** The fake wallet's address for an X account id (tests and scripts). */
export async function fakeWalletAddress(xUserId: string): Promise<Address> {
  let address = addresses.get(xUserId);
  if (!address) {
    address = (await walletKeys(xUserId)).address;
    addresses.set(xUserId, address);
  }
  return address;
}

/** The fake organization's record of an X account's wallet, as Bench saves it at sign-up. */
export async function fakeTurnkeyWalletDetails(
  xUserId: string
): Promise<WalletDetails> {
  return {
    turnkeySubOrganizationId: subOrganizationId(xUserId),
    turnkeyWalletId: walletIdFor(xUserId),
    walletAddress: await fakeWalletAddress(xUserId),
  };
}

/**
 * A generated member's fake wallet as a signer, for end-to-end tests and dev
 * scripts: where a member's browser signs with their Turnkey session, these
 * sign with the key the fake organization derives from the X id.
 */
export async function fakeTurnkeyWalletSigner(
  xUserId: string
): Promise<KeyPairSigner> {
  assertFake();
  return createSignerFromKeyPair((await walletKeys(xUserId)).keyPair);
}

/** A generated member's wallet, sealed as sign-up seals a real one (dev tooling and tests). */
export async function sealFakeTurnkeyWallet(
  xUserId: string
): Promise<SealedWallet> {
  assertFake();
  return sealWallet(xUserId, await fakeTurnkeyWalletDetails(xUserId));
}

// ---------------------------------------------------------------- shared state

type FakeSession = {
  organizationId: string;
  userId: string;
  xUserId: string;
  expiresAt: number;
  /** The session profile it was made under: the signing-only one, or none (read-write). */
  sessionProfileId?: string;
  /** Its id as an API key of the user, for listing and deleting it. */
  apiKeyId?: string;
};
type FakeState = {
  /** Session keys `oauthLogin` registered, by compressed public key. */
  sessions: Map<string, FakeSession>;
  /** Authorization codes already exchanged: X codes work once. */
  usedCodes: Set<string>;
  /** The keys handed out for an X login's exchange, by public key, until they are used. */
  exchangeKeys: Map<string, { privateKey: string; expiresAt: number }>;
  /**
   * Which X account each sub-organization belongs to: the X accounts seen in
   * OIDC tokens, plus those registered with registerFakeTurnkeyAccounts.
   */
  organizations: Map<string, string>;
};
/**
 * Where `next dev` keeps the session keys between restarts. Tests and
 * scripts keep them in memory only.
 */
const SESSIONS_FILE =
  process.env.NODE_ENV === "development"
    ? join(tmpdir(), "bench-fake-turnkey-sessions.json")
    : null;

// One dev server process: the routes and Bench's own server code share this.
const globalFake = globalThis as typeof globalThis & {
  benchFakeTurnkey?: FakeState;
};
const state: FakeState = (globalFake.benchFakeTurnkey ??= (() => {
  const fresh: FakeState = {
    sessions: new Map(),
    usedCodes: new Set(),
    exchangeKeys: new Map(),
    organizations: new Map(),
  };
  if (SESSIONS_FILE) loadSessionsInto(fresh, SESSIONS_FILE);
  return fresh;
})());

/** Forgets every session, used code, exchange key and known X account (tests). */
export function resetFakeTurnkey() {
  state.sessions.clear();
  state.usedCodes.clear();
  state.exchangeKeys.clear();
  state.organizations.clear();
}

/**
 * Adds the sessions saved in `file` that haven't expired, and the X
 * accounts they belong to. A missing, unreadable or malformed file adds
 * nothing: it must never stop the dev server.
 */
function loadSessionsInto(target: FakeState, file: string) {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  }
  const entries = (saved as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(entries)) return;
  const now = Date.now();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [publicKey, session] = entry as [unknown, Partial<FakeSession>];
    if (
      typeof publicKey !== "string" ||
      !/^0[23][0-9a-f]{64}$/.test(publicKey) ||
      typeof session?.organizationId !== "string" ||
      typeof session.userId !== "string" ||
      typeof session.xUserId !== "string" ||
      typeof session.expiresAt !== "number" ||
      !(session.expiresAt > now) ||
      session.organizationId !== subOrganizationId(session.xUserId) ||
      session.userId !== userIdFor(session.xUserId)
    )
      continue;
    target.sessions.set(publicKey, {
      organizationId: session.organizationId,
      userId: session.userId,
      xUserId: session.xUserId,
      expiresAt: session.expiresAt,
      // A saved scoped session stays scoped after a restart.
      ...(typeof session.sessionProfileId === "string"
        ? { sessionProfileId: session.sessionProfileId }
        : {}),
      ...(typeof session.apiKeyId === "string"
        ? { apiKeyId: session.apiKeyId }
        : {}),
    });
    target.organizations.set(session.organizationId, session.xUserId);
  }
}

/** Writes the sessions that haven't expired to `file`; a failed write is only logged. */
function saveSessions(file: string) {
  const now = Date.now();
  try {
    writeFileSync(
      file,
      JSON.stringify({
        sessions: [...state.sessions].filter(
          ([, session]) => session.expiresAt > now
        ),
      })
    );
  } catch (error) {
    console.error("[fake-turnkey] sessions not saved:", error);
  }
}

/** Saves the sessions to a file and loads them back (tests: a dev server's restart). */
export const fakeTurnkeySessionsFile = {
  save: (file: string) => saveSessions(file),
  load: (file: string) => loadSessionsInto(state, file),
};

/**
 * Makes X accounts known to the fake organization without a sign-in, so the
 * check before opening a token can find their sub-organizations and wallets.
 * Dev tooling passes the `x_user_id` column; any id is fine, since everything
 * the fake answers is derived from the id itself.
 */
export function registerFakeTurnkeyAccounts(xUserIds: readonly string[]) {
  assertFake();
  for (const xUserId of xUserIds) {
    if (typeof xUserId !== "string" || !xUserId)
      throw new Error("Not an X account id");
    state.organizations.set(subOrganizationId(xUserId), xUserId);
  }
}

// ---------------------------------------------------------------- encodings

const base64url = (bytes: Uint8Array | Buffer) =>
  Buffer.from(bytes).toString("base64url");
const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest();
const hexToBytes = (hex: string) => {
  if (!/^([0-9a-f]{2})+$/i.test(hex)) throw new FakeTurnkeyError(3, "Not hex");
  return new Uint8Array(Buffer.from(hex, "hex"));
};
const bytesToHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** Base58Check, as Turnkey encodes credential bundles. */
function base58check(payload: Uint8Array): string {
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  return getBase58Decoder().decode(new Uint8Array([...payload, ...checksum]));
}

/** A JWT part that both base64url readers and `atob` (as @turnkey/core reads sessions) accept. */
const jwtPart = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64").replace(/=+$/, "");
const readJwtPart = (part: string) =>
  JSON.parse(Buffer.from(part, "base64").toString("utf8")) as Record<
    string,
    unknown
  >;

/** HMAC-sealed values: X codes, bearer tokens and OIDC tokens. */
function seal(kind: string, payload: object): string {
  const body = base64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${base64url(hmac(`${kind}.${body}`))}`;
}
function open(kind: string, token: string): Record<string, unknown> {
  const [body, mac] = token.split(".");
  if (!body || !mac) throw new FakeTurnkeyError(3, `Invalid ${kind}`);
  const expected = Buffer.from(base64url(hmac(`${kind}.${body}`)));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given))
    throw new FakeTurnkeyError(16, `Invalid ${kind}`);
  const payload = JSON.parse(
    Buffer.from(body, "base64url").toString("utf8")
  ) as Record<string, unknown>;
  if (typeof payload.e === "number" && payload.e <= Date.now())
    throw new FakeTurnkeyError(16, `Expired ${kind}`);
  return payload;
}

// ---------------------------------------------------------------- the fake's signing keys

/** A P-256 key of the fake's, derived like everything else. */
function signingKey(label: string) {
  const d = hmac(label);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const publicKey = ecdh.getPublicKey(); // uncompressed, 65 bytes
  const key = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: base64url(d),
      x: base64url(publicKey.subarray(1, 33)),
      y: base64url(publicKey.subarray(33)),
    },
    format: "jwk",
  });
  return { key, publicKeyHex: publicKey.toString("hex") };
}
/** Signs session tokens. */
const notarizer = signingKey("notarizer");
/** Signs the keys X logins are encrypted to. */
const tlsFetcher = signingKey("tls-fetcher");

const P256_N = BigInt(
  "0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"
);

/** Signs a session token as Turnkey's notarizer does: P-256 over sha256(sha256(header.payload)), low S. */
function signSessionToken(claims: object): string {
  const header = jwtPart({ alg: "ES256", typ: "JWT" });
  const payload = jwtPart(claims);
  const firstHash = sha256(`${header}.${payload}`);
  const signature = nodeSign("sha256", firstHash, {
    key: notarizer.key,
    dsaEncoding: "ieee-p1363",
  });
  let s = BigInt(`0x${signature.subarray(32).toString("hex")}`);
  if (s > P256_N / 2n) s = P256_N - s;
  const lowS = Buffer.concat([
    signature.subarray(0, 32),
    Buffer.from(s.toString(16).padStart(64, "0"), "hex"),
  ]);
  return `${header}.${payload}.${base64url(lowS)}`;
}

// ---------------------------------------------------------------- errors

/** Turnkey-style errors: a gRPC-like code and a message. */
export class FakeTurnkeyError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "FakeTurnkeyError";
  }
  get status() {
    return this.code === 16 ? 401 : this.code === 7 ? 403 : 400;
  }
}

// ---------------------------------------------------------------- fake X

/** The fake X page's authorization code for a handle, bound to the PKCE challenge and redirect. */
export function fakeXAuthorizationCode(input: {
  handle: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
}): string {
  assertFake();
  if (input.clientId !== FAKE_X_CLIENT_ID)
    throw new FakeTurnkeyError(3, "Unknown X app");
  if (input.redirectUri !== serverEnv.X_REDIRECT_URI)
    throw new FakeTurnkeyError(
      3,
      "The redirect URI isn't the X app's callback"
    );
  if (input.codeChallengeMethod !== "S256" || !input.codeChallenge)
    throw new FakeTurnkeyError(3, "PKCE S256 is required");
  if (!/^[a-z0-9_]{1,15}$/.test(input.handle))
    throw new FakeTurnkeyError(3, "Not an X handle");
  return seal("code", {
    h: input.handle,
    r: input.redirectUri,
    c: input.codeChallenge,
    n: randomUUID(),
    e: Date.now() + 10 * 60 * 1000,
  });
}

function profileFor(handle: string): XProfile {
  return { id: fakeXUserId(handle), username: handle, name: `Fake ${handle}` };
}

// ---------------------------------------------------------------- OIDC tokens

type OidcClaims = { sub: string; nonce: string; aud: string };

function readOidcToken(token: string): OidcClaims {
  const [header, payload, signature] = token.split(".");
  if (!header || !payload || !signature)
    throw new FakeTurnkeyError(3, "Invalid OIDC token");
  open("oidc", `${payload}.${signature}`);
  const claims = readJwtPart(payload);
  if (
    typeof claims.sub !== "string" ||
    typeof claims.nonce !== "string" ||
    claims.iss !== FAKE_ISSUER ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 <= Date.now()
  ) {
    throw new FakeTurnkeyError(16, "Invalid or expired OIDC token");
  }
  state.organizations.set(subOrganizationId(claims.sub), claims.sub);
  return { sub: claims.sub, nonce: claims.nonce, aud: String(claims.aud) };
}

function issueOidcToken(claims: Record<string, unknown>): string {
  const header = jwtPart({ alg: "HS256", typ: "JWT" });
  const sealed = seal("oidc", claims);
  // The token's payload is the sealed body, readable like any JWT payload.
  const [body, mac] = sealed.split(".");
  return `${header}.${body}.${mac}`;
}

// ---------------------------------------------------------------- the API Bench's server calls

type Input<K extends keyof TurnkeyApi> = Parameters<TurnkeyApi[K]>[0];
type Output<K extends keyof TurnkeyApi> = Awaited<ReturnType<TurnkeyApi[K]>>;

function xUserIdFor(organizationId: string): string {
  const xUserId = state.organizations.get(organizationId);
  if (!xUserId)
    throw new FakeTurnkeyError(
      5,
      "No such sub-organization in the fake organization"
    );
  return xUserId;
}

const timestamp = () => ({
  seconds: String(Math.floor(Date.now() / 1000)),
  nanos: "0",
});

function walletRecord(xUserId: string) {
  return {
    walletId: walletIdFor(xUserId),
    walletName: WALLET_NAME,
    createdAt: timestamp(),
    updatedAt: timestamp(),
    exported: false,
    imported: false,
  };
}

async function accountRecord(xUserId: string, withWalletDetails = false) {
  const { address } = await walletKeys(xUserId);
  return {
    walletAccountId: accountIdFor(xUserId),
    organizationId: subOrganizationId(xUserId),
    walletId: walletIdFor(xUserId),
    curve: "CURVE_ED25519",
    pathFormat: "PATH_FORMAT_BIP32",
    path: "m/44'/501'/0'/0'",
    addressFormat: "ADDRESS_FORMAT_SOLANA",
    address,
    createdAt: timestamp(),
    updatedAt: timestamp(),
    ...(withWalletDetails ? { walletDetails: walletRecord(xUserId) } : {}),
  };
}

/** Both steps of an X login name Bench's organization and its X credential. */
function checkXCredential(input: {
  organizationId?: string;
  oauth2CredentialId: string;
}) {
  if (
    input.organizationId !== FAKE_TURNKEY_ORGANIZATION_ID ||
    input.oauth2CredentialId !== FAKE_X_CREDENTIAL_ID
  )
    throw new FakeTurnkeyError(
      5,
      "Unknown organization or OAuth 2.0 credential"
    );
}

/**
 * The X login inside an exchange's encrypted message, checked as Turnkey
 * checks it and refused in its words (asked on the test organization,
 * 2026-12-12). A key works for one exchange, whatever comes of it: used
 * again, it gets Turnkey's general refusal.
 */
function openXLogin(input: Input<"oauth2Authenticate">) {
  const key = state.exchangeKeys.get(input.targetPublicKey);
  state.exchangeKeys.delete(input.targetPublicKey);
  if (!key) throw new FakeTurnkeyError(13, "internal server error");
  if (key.expiresAt <= Date.now())
    throw new FakeTurnkeyError(3, "ingress target has expired");
  let login: Record<string, unknown>;
  try {
    const { encappedPublic, ciphertext } = JSON.parse(input.encryptedMessage);
    login = JSON.parse(
      new TextDecoder().decode(
        hpkeDecrypt({
          ciphertextBuf: hexToBytes(ciphertext),
          encappedKeyBuf: hexToBytes(encappedPublic),
          receiverPriv: key.privateKey,
          purposeBinding: oauth2AuthenticatePurposeBinding(
            input.oauth2CredentialId
          ),
        })
      )
    );
  } catch {
    throw new FakeTurnkeyError(
      3,
      "failed to decrypt encrypted ingress message"
    );
  }
  if (
    login.organization_id !== input.organizationId ||
    login.oauth2_credential_id !== input.oauth2CredentialId ||
    login.client_id !== FAKE_X_CLIENT_ID ||
    login.provider !== "OAUTH2_PROVIDER_X"
  )
    throw new FakeTurnkeyError(
      3,
      "OAuth authentication credential configuration mismatch"
    );
  const text = (name: string) => String(login[name] ?? "");
  const nonce = text("nonce");
  if (!/^[0-9a-f]{64}$/.test(nonce))
    throw new FakeTurnkeyError(3, "invalid OAuth nonce");
  const codeVerifier = text("code_verifier");
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier))
    throw new FakeTurnkeyError(3, "invalid OAuth PKCE verifier");
  return {
    authCode: text("auth_code"),
    codeVerifier,
    redirectUri: text("redirect_uri"),
    nonce,
    bearerTokenTargetPublicKey: text("bearer_token_target_public_key"),
  };
}

const fakeApi = {
  /** An X login's first step: a new key, signed for Bench's organization and no user, good for 5 minutes. */
  async initOauth2Authenticate(input: Input<"initOauth2Authenticate">) {
    assertFake();
    checkXCredential(input);
    if (
      input.encryptionSuite !== "TRANSPORT_ENCRYPTION_SUITE_ENCLAVE_ENCRYPT_V2"
    )
      throw new FakeTurnkeyError(3, "Unsupported encryption suite");
    const key = generateP256KeyPair();
    state.exchangeKeys.set(key.publicKeyUncompressed, {
      privateKey: key.privateKey,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    const data = Buffer.from(
      JSON.stringify({
        targetPublic: key.publicKeyUncompressed,
        organizationId: input.organizationId,
        userId: "",
      })
    );
    return {
      enclaveTargetMessage: JSON.stringify({
        version: "v1.0.0",
        data: data.toString("hex"),
        dataSignature: nodeSign("sha256", data, tlsFetcher.key).toString("hex"),
        enclaveQuorumPublic: tlsFetcher.publicKeyHex,
      }),
    } as unknown as Output<"initOauth2Authenticate">;
  },

  /** An X login's second step: what X would answer, for a login encrypted to a key of the first one's. */
  async oauth2Authenticate(input: Input<"oauth2Authenticate">) {
    assertFake();
    checkXCredential(input);
    const login = openXLogin(input);
    const code = open("code", login.authCode);
    if (state.usedCodes.has(login.authCode))
      throw new FakeTurnkeyError(16, "The authorization code was already used");
    state.usedCodes.add(login.authCode);
    if (code.r !== login.redirectUri)
      throw new FakeTurnkeyError(
        3,
        "The redirect URI doesn't match the authorization"
      );
    const challenge = base64url(sha256(login.codeVerifier));
    if (challenge !== code.c)
      throw new FakeTurnkeyError(
        3,
        "The PKCE verifier doesn't match the challenge"
      );
    const handle = String(code.h);
    const bearerToken = seal("bearer", {
      h: handle,
      e: Date.now() + 2 * 60 * 60 * 1000,
    });
    const encrypted = hpkeEncrypt({
      plainTextBuf: new TextEncoder().encode(bearerToken),
      targetKeyBuf: hexToBytes(login.bearerTokenTargetPublicKey),
    });
    const now = Math.floor(Date.now() / 1000);
    const oidcToken = issueOidcToken({
      iss: FAKE_ISSUER,
      aud: FAKE_X_CLIENT_ID,
      sub: fakeXUserId(handle),
      nonce: login.nonce,
      iat: now,
      exp: now + 10 * 60,
      encrypted_bearer_token: base58check(encrypted),
    });
    return { oidcToken } as unknown as Output<"oauth2Authenticate">;
  },

  async getSubOrgIds(input: Input<"getSubOrgIds">) {
    assertFake();
    if (input?.filterType === "WALLET_ACCOUNT_ADDRESS" && input.filterValue) {
      if (input.organizationId !== FAKE_TURNKEY_ORGANIZATION_ID)
        throw new FakeTurnkeyError(5, "Unknown organization");
      // Every known X account whose derived wallet has this address.
      const organizationIds: string[] = [];
      for (const [organizationId, xUserId] of state.organizations) {
        if ((await fakeWalletAddress(xUserId)) === input.filterValue)
          organizationIds.push(organizationId);
      }
      return { organizationIds } as unknown as Output<"getSubOrgIds">;
    }
    if (input?.filterType !== "OIDC_TOKEN" || !input.filterValue)
      throw new FakeTurnkeyError(
        3,
        "The fake organization filters by OIDC token or wallet address only"
      );
    const { sub } = readOidcToken(input.filterValue);
    return {
      organizationIds: [subOrganizationId(sub)],
    } as unknown as Output<"getSubOrgIds">;
  },

  /** The sub-organization's root user, with the X login as the parent organization reads it. */
  async getUsers(input: Input<"getUsers">) {
    assertFake();
    const xUserId = xUserIdFor(input?.organizationId ?? "");
    return {
      users: [
        {
          userId: userIdFor(xUserId),
          userName: "Bench member",
          authenticators: [],
          // The signing sessions: API keys that expire.
          apiKeys: apiKeysOf(userIdFor(xUserId)),
          userTags: [],
          oauthProviders: [
            {
              providerId: providerIdFor(xUserId),
              providerName: "X",
              issuer: FAKE_ISSUER,
              audience: FAKE_X_CLIENT_ID,
              // How the real organization records an X login: the X account's
              // id by itself (read 2026-12-01; §4.2).
              subject: xUserId,
              createdAt: timestamp(),
              updatedAt: timestamp(),
            },
          ],
          createdAt: timestamp(),
          updatedAt: timestamp(),
          mfaPolicies: [],
        },
      ],
    } as unknown as Output<"getUsers">;
  },

  async createSubOrganization(): Promise<Output<"createSubOrganization">> {
    // Every X account already has its sub-organization here; sign-up never gets this far.
    throw new FakeTurnkeyError(
      9,
      "The fake organization already has every X account's sub-organization"
    );
  },

  async getWallets(input: Input<"getWallets">) {
    assertFake();
    return {
      wallets: [walletRecord(xUserIdFor(input?.organizationId ?? ""))],
    } as unknown as Output<"getWallets">;
  },

  async createWallet(): Promise<Output<"createWallet">> {
    throw new FakeTurnkeyError(
      9,
      "The fake organization already has every wallet"
    );
  },

  async getWalletAccounts(input: Input<"getWalletAccounts">) {
    assertFake();
    const xUserId = xUserIdFor(input.organizationId ?? "");
    if (input.walletId && input.walletId !== walletIdFor(xUserId))
      return { accounts: [] } as unknown as Output<"getWalletAccounts">;
    return {
      accounts: [await accountRecord(xUserId)],
    } as unknown as Output<"getWalletAccounts">;
  },

  async createWalletAccounts(): Promise<Output<"createWalletAccounts">> {
    throw new FakeTurnkeyError(
      9,
      "The fake organization already has every wallet account"
    );
  },

  async oauthLogin(input: Input<"oauthLogin">) {
    assertFake();
    const claims = readOidcToken(input.oidcToken);
    // Turnkey's rule: the OIDC nonce is SHA-256 of the session key's hex text.
    const expectedNonce = createHash("sha256")
      .update(input.publicKey, "utf8")
      .digest("hex");
    if (claims.nonce !== expectedNonce)
      throw new FakeTurnkeyError(
        3,
        "The OIDC token's nonce doesn't name this public key"
      );
    if (input.organizationId !== subOrganizationId(claims.sub))
      throw new FakeTurnkeyError(
        7,
        "The OIDC token isn't for a user of this organization"
      );
    if (!/^0[23][0-9a-f]{64}$/.test(input.publicKey))
      throw new FakeTurnkeyError(3, "Not a compressed P-256 public key");
    const seconds = Number(input.expirationSeconds ?? 900);
    if (!Number.isInteger(seconds) || seconds <= 0)
      throw new FakeTurnkeyError(3, "Invalid expiration");
    const userId = userIdFor(claims.sub);
    if (input.invalidateExisting) {
      for (const [key, session] of state.sessions)
        if (session.userId === userId) state.sessions.delete(key);
    }
    const expiresAt = Date.now() + seconds * 1000;
    // A session profile scopes the session: the fake knows Bench's signing-only one.
    const sessionProfileId = input.sessionProfileId || undefined;
    if (sessionProfileId && sessionProfileId !== FAKE_SESSION_PROFILE_ID)
      throw new FakeTurnkeyError(5, "Unknown session profile");
    state.sessions.set(input.publicKey, {
      organizationId: input.organizationId,
      userId,
      xUserId: claims.sub,
      expiresAt,
      sessionProfileId,
      apiKeyId: createHash("sha256")
        .update(`api-key:${input.publicKey}`)
        .digest("hex")
        .slice(0, 32),
    });
    if (SESSIONS_FILE) saveSessions(SESSIONS_FILE);
    const session = signSessionToken({
      exp: Math.floor(expiresAt / 1000),
      public_key: input.publicKey,
      // Turnkey names a scoped session by its profile's name.
      session_type: sessionProfileId ? FAKE_SESSION_PROFILE_NAME : READ_WRITE,
      user_id: userId,
      organization_id: input.organizationId,
      ...(sessionProfileId
        ? {
            session_profile_id: sessionProfileId,
            scope: FAKE_SESSION_PROFILE_SCOPE,
          }
        : {}),
    });
    return { session } as unknown as Output<"oauthLogin">;
  },

  /** The parent organization's session profiles: Bench's own, under the fake's id. */
  async getSessionProfiles(input: Input<"getSessionProfiles">) {
    assertFake();
    if (input?.organizationId !== FAKE_TURNKEY_ORGANIZATION_ID)
      throw new FakeTurnkeyError(5, "Unknown organization");
    return {
      sessionProfiles: [
        {
          sessionProfileId: FAKE_SESSION_PROFILE_ID,
          sessionProfileName: FAKE_SESSION_PROFILE_NAME,
          scope: FAKE_SESSION_PROFILE_SCOPE,
          expirationSeconds: String(SESSION_PROFILE_SECONDS),
          createdAt: timestamp(),
          updatedAt: timestamp(),
        },
      ],
    } as unknown as Output<"getSessionProfiles">;
  },
};

/** The fake session profile: Bench's own, under the fake's id (env.ts: FAKE_SESSION_PROFILE_ID). */
const FAKE_SESSION_PROFILE_NAME = SESSION_PROFILE_NAME;
const FAKE_SESSION_PROFILE_SCOPE = SESSION_PROFILE_SCOPE;
/** What a signing-only session may ask the fake: reads, signing, and deleting its key. */
const SCOPED_PATHS = new Set([
  "public/v1/query/list_wallets",
  "public/v1/query/list_wallet_accounts",
  "public/v1/query/list_api_keys",
  "public/v1/query/get_api_keys",
  "public/v1/submit/sign_transaction",
]);

/** A user's live session keys, as Turnkey lists API keys: each expires. */
function apiKeysOf(userId: string) {
  const now = Date.now();
  return [...state.sessions.entries()]
    .filter(
      ([, session]) => session.userId === userId && session.expiresAt > now
    )
    .map(([publicKey, session]) => ({
      apiKeyId: session.apiKeyId ?? publicKey.slice(0, 32),
      apiKeyName: "session",
      // As Turnkey lists a login's key: with the profile it was made under.
      credential: {
        publicKey,
        type: "CREDENTIAL_TYPE_LOGIN",
        ...(session.sessionProfileId
          ? { sessionProfileId: session.sessionProfileId }
          : {}),
      },
      expirationSeconds: String(
        Math.max(1, Math.floor((session.expiresAt - now) / 1000))
      ),
      createdAt: timestamp(),
      updatedAt: timestamp(),
    }));
}

/** The fake organization as Bench's server sees it. */
export function fakeTurnkeyServer(): TurnkeyServer {
  assertFake();
  return {
    api: fakeApi as unknown as TurnkeyApi,
    encryptXLogin: (bundle, enclaveTargetMessage) =>
      encryptOauth2ToBundle({
        bundle,
        enclaveTargetMessage,
        dangerouslyOverrideTlsFetcherPublicKey: tlsFetcher.publicKeyHex,
      }),
    verifySessionSignature: (token) =>
      verifySessionJwtSignature(token, notarizer.publicKeyHex),
    fetchXProfile: async (bearerToken) =>
      profileFor(String(open("bearer", bearerToken).h)),
  };
}

// ---------------------------------------------------------------- the API the browser calls

async function sessionForStamp(
  stampHeader: string | null,
  body: string
): Promise<FakeSession> {
  if (!stampHeader) throw new FakeTurnkeyError(16, "The request has no stamp");
  let stamp: { publicKey?: string; scheme?: string; signature?: string };
  try {
    stamp = JSON.parse(Buffer.from(stampHeader, "base64url").toString("utf8"));
  } catch {
    throw new FakeTurnkeyError(16, "The stamp can't be read");
  }
  if (
    stamp.scheme !== "SIGNATURE_SCHEME_TK_API_P256" ||
    !stamp.publicKey ||
    !stamp.signature
  )
    throw new FakeTurnkeyError(16, "Unsupported stamp");
  let valid = false;
  try {
    valid = await verifyStampSignature(stamp.publicKey, stamp.signature, body);
  } catch {
    valid = false;
  }
  if (!valid)
    throw new FakeTurnkeyError(16, "The stamp's signature is invalid");
  const session = state.sessions.get(stamp.publicKey);
  if (!session || session.expiresAt <= Date.now())
    throw new FakeTurnkeyError(
      16,
      "No active session for this key. Sign in again."
    );
  return session;
}

async function signTransaction(
  session: FakeSession,
  request: Record<string, unknown>
) {
  const parameters = (request.parameters ?? {}) as Record<string, unknown>;
  if (request.type !== "ACTIVITY_TYPE_SIGN_TRANSACTION_V2")
    throw new FakeTurnkeyError(3, "Unsupported activity type");
  if (parameters.type !== "TRANSACTION_TYPE_SOLANA")
    throw new FakeTurnkeyError(3, "Only Solana transactions");
  const { keyPair, address } = await walletKeys(session.xUserId);
  if (parameters.signWith !== address)
    throw new FakeTurnkeyError(
      5,
      "signWith isn't a wallet account of this organization"
    );
  const transaction = getTransactionDecoder().decode(
    hexToBytes(String(parameters.unsignedTransaction ?? ""))
  );
  // A signing-only session signs no durable-nonce transaction, as the
  // profile's scope says (session-profile.ts).
  if (session.sessionProfileId && sessionScopeRefuses(transaction.messageBytes))
    throw new FakeTurnkeyError(
      7,
      "The session's profile doesn't allow this transaction: it starts by advancing a durable nonce"
    );
  // Turnkey adds only the signer's signature, and none if it isn't a required
  // signer (Turnkey team, 2026-11-09); every other byte stays as sent.
  const signatures = { ...transaction.signatures };
  if (address in signatures) {
    signatures[address] = await signBytes(
      keyPair.privateKey,
      transaction.messageBytes
    );
  }
  const signedTransaction = bytesToHex(
    new Uint8Array(
      getTransactionEncoder().encode({ ...transaction, signatures })
    )
  );
  return {
    activity: {
      id: randomUUID(),
      organizationId: session.organizationId,
      status: "ACTIVITY_STATUS_COMPLETED",
      type: request.type,
      result: { signTransactionResult: { signedTransaction } },
      createdAt: timestamp(),
      updatedAt: timestamp(),
    },
  };
}

/** Answers one of @turnkey/core's requests: /public/v1/<path>. */
export async function handleFakeTurnkeyRequest(
  path: string,
  request: Request
): Promise<Response> {
  try {
    assertFake();
    const body = await request.text();
    const session = await sessionForStamp(request.headers.get("x-stamp"), body);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      throw new FakeTurnkeyError(3, "The body isn't JSON");
    }
    if (parsed.organizationId !== session.organizationId)
      throw new FakeTurnkeyError(7, "The session is for another organization");
    // A signing-only session (Bench's profile): reads and signing, nothing
    // else, as the profile's scope says.
    if (session.sessionProfileId && !SCOPED_PATHS.has(path))
      throw new FakeTurnkeyError(
        7,
        "The session's profile doesn't allow this activity"
      );
    switch (path) {
      case "public/v1/query/list_wallets":
        return Response.json({ wallets: [walletRecord(session.xUserId)] });
      case "public/v1/query/list_wallet_accounts": {
        if (parsed.walletId && parsed.walletId !== walletIdFor(session.xUserId))
          return Response.json({ accounts: [] });
        return Response.json({
          accounts: [
            await accountRecord(
              session.xUserId,
              parsed.includeWalletDetails === true
            ),
          ],
        });
      }
      case "public/v1/submit/sign_transaction":
        return Response.json(await signTransaction(session, parsed));
      case "public/v1/query/list_api_keys":
      case "public/v1/query/get_api_keys":
        return Response.json({ apiKeys: apiKeysOf(session.userId) });
      case "public/v1/submit/delete_api_keys": {
        const ids = (parsed.parameters as { apiKeyIds?: unknown })?.apiKeyIds;
        if (!Array.isArray(ids))
          throw new FakeTurnkeyError(3, "No API keys named");
        for (const [key, other] of state.sessions)
          if (other.userId === session.userId && ids.includes(other.apiKeyId))
            state.sessions.delete(key);
        if (SESSIONS_FILE) saveSessions(SESSIONS_FILE);
        return Response.json({
          activity: {
            id: randomUUID(),
            organizationId: session.organizationId,
            status: "ACTIVITY_STATUS_COMPLETED",
            type: "ACTIVITY_TYPE_DELETE_API_KEYS",
            result: { deleteApiKeysResult: { apiKeyIds: ids } },
            createdAt: timestamp(),
            updatedAt: timestamp(),
          },
        });
      }
      default:
        throw new FakeTurnkeyError(
          12,
          `The fake organization doesn't answer ${path}`
        );
    }
  } catch (error) {
    const fake =
      error instanceof FakeTurnkeyError
        ? error
        : new FakeTurnkeyError(13, "The fake organization failed");
    return Response.json(
      { code: fake.code, message: fake.message, details: [] },
      { status: fake.code === 13 ? 500 : fake.status }
    );
  }
}
