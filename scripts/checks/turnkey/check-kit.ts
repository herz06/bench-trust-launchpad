/**
 * What the verification round's checks on the TEST Turnkey organization
 * share (usage-controls.ts, attested-stamps.ts), in the manner of
 * sessions.ts: settings from `.env.turnkey-test` through
 * `~/.config/bench/turnkey-test/run.sh repo <worktree> <file>`, never
 * `.env.local`; scratch sub-organizations made here and deleted at the end;
 * no key printed, and Turnkey's words cut short.
 *
 * Where the installed SDK has no method (usage controls, attested stamps),
 * requests are built here and stamped with the installed
 * `@turnkey/api-key-stamper`, as the SDK stamps its own.
 */
import { ApiKeyStamper, SignatureFormat } from "@turnkey/api-key-stamper";
import { generateP256KeyPair } from "@turnkey/crypto";
import { Turnkey, TurnkeyApiClient } from "@turnkey/sdk-server";
import {
  address,
  appendTransactionMessageInstruction,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";

export const organizationId = process.env.TURNKEY_ORGANIZATION_ID ?? "";
const apiPublicKey = process.env.TURNKEY_API_PUBLIC_KEY ?? "";
const apiPrivateKey = process.env.TURNKEY_API_PRIVATE_KEY ?? "";
export const apiBaseUrl = (
  process.env.TURNKEY_API_URL || "https://api.turnkey.com"
).replace(/\/+$/, "");
if (!organizationId || !apiPublicKey || !apiPrivateKey) {
  console.error(
    "Missing TURNKEY_ORGANIZATION_ID, TURNKEY_API_PUBLIC_KEY or TURNKEY_API_PRIVATE_KEY."
  );
  process.exit(2);
}

export type Key = { publicKey: string; privateKey: string };
export type Client = ReturnType<typeof client>;
/** The parent organization's API key, as the settings give it. */
export const parentKey: Key = {
  publicKey: apiPublicKey,
  privateKey: apiPrivateKey,
};
export const client = (organization: string, key: Key) =>
  new Turnkey({
    apiBaseUrl,
    defaultOrganizationId: organization,
    apiPublicKey: key.publicKey,
    apiPrivateKey: key.privateKey,
  }).apiClient();
export const parent = client(organizationId, parentKey);

/** Turnkey's error text, cut short; it never holds a private key. */
export const why = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 240);
export const pause = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export const line = (check: string, text: string) =>
  console.log(`${check.padEnd(4)} ${text}`);

/** What stamps a request: its header's name and value. */
export type Stamper = {
  stamp(
    payload: string
  ): Promise<{ stampHeaderName: string; stampHeaderValue: string }>;
};

/** An API key's stamp (X-Stamp), as the SDK's own. */
export const keyStamper = (key: Key): Stamper =>
  new ApiKeyStamper({
    apiPublicKey: key.publicKey,
    apiPrivateKey: key.privateKey,
  });

/**
 * An attested stamp (X-Stamp-Attested): a key the caller picked, vouched
 * for by an OIDC token whose nonce is that key's hash, as @turnkey/core's
 * AttestedStamper makes it with scheme STAMP_ATTESTED_SCHEME_P256_OIDC
 * (core/dist/__stampers__/attested/base.js; Turnkey's
 * api-reference/overview/stamps.mdx).
 */
export function attestedStamper(key: Key, oidcToken: string): Stamper {
  const signer = new ApiKeyStamper({
    apiPublicKey: key.publicKey,
    apiPrivateKey: key.privateKey,
  });
  return {
    async stamp(payload) {
      const signature = await signer.sign(payload, SignatureFormat.Der);
      const stamp = {
        publicKeyAttestation: oidcToken,
        scheme: "STAMP_ATTESTED_SCHEME_P256_OIDC",
        publicKey: key.publicKey,
        signature,
      };
      return {
        stampHeaderName: "X-Stamp-Attested",
        stampHeaderValue: Buffer.from(JSON.stringify(stamp)).toString(
          "base64url"
        ),
      };
    },
  };
}

/** A client of the SDK's whose every request is stamped by `stamper`. */
export const stampedClient = (organization: string, stamper: Stamper) =>
  new TurnkeyApiClient({
    stamper: stamper as never,
    apiBaseUrl,
    organizationId: organization,
  });

/** What Turnkey answered a raw request: its status and body, never thrown. */
export type RawAnswer = { status: number; body: Record<string, unknown> };

/** A request to Turnkey's public API, built and stamped here. */
export async function raw(
  path: string,
  body: Record<string, unknown>,
  stamper: Stamper
): Promise<RawAnswer> {
  const text = JSON.stringify(body);
  const stamp = await stamper.stamp(text);
  try {
    const response = await fetch(`${apiBaseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [stamp.stampHeaderName]: stamp.stampHeaderValue,
      },
      body: text,
    });
    let answer: Record<string, unknown> = {};
    try {
      answer = (await response.json()) as Record<string, unknown>;
    } catch {
      answer = { message: `${response.status} ${response.statusText}` };
    }
    return { status: response.status, body: answer };
  } catch (error) {
    return { status: 0, body: { message: why(error) } };
  }
}

/** Turnkey's words in a raw answer, cut short. */
export const said = (answer: RawAnswer) =>
  `${answer.status} ${String(answer.body.message ?? JSON.stringify(answer.body)).slice(0, 240)}`;

const TERMINAL = new Set([
  "ACTIVITY_STATUS_COMPLETED",
  "ACTIVITY_STATUS_FAILED",
  "ACTIVITY_STATUS_REJECTED",
  "ACTIVITY_STATUS_CONSENSUS_NEEDED",
]);

/** An activity, raw: submitted, then read until it is done (or ten seconds pass). */
export async function rawActivity(
  path: string,
  type: string,
  organization: string,
  parameters: Record<string, unknown>,
  stamper: Stamper
): Promise<RawAnswer & { activity?: Record<string, unknown> }> {
  const answer = await raw(
    path,
    {
      type,
      timestampMs: String(Date.now()),
      organizationId: organization,
      parameters,
    },
    stamper
  );
  let activity = answer.body.activity as Record<string, unknown> | undefined;
  for (
    let tries = 0;
    activity && !TERMINAL.has(String(activity.status)) && tries < 10;
    tries++
  ) {
    await pause(1_000);
    const read = await raw(
      "/public/v1/query/get_activity",
      { organizationId: organization, activityId: activity.id },
      stamper
    );
    activity = (read.body.activity as Record<string, unknown>) ?? activity;
  }
  return { ...answer, activity };
}

/** Whether an activity's answer says it was done. */
export const done = (answer: {
  status: number;
  activity?: Record<string, unknown>;
}) =>
  answer.status === 200 &&
  answer.activity?.status === "ACTIVITY_STATUS_COMPLETED";

export const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const made: Array<{ id: string; root: Client }> = [];

/**
 * A scratch sub-organization with one Solana wallet; its root user is an
 * API key kept in memory, and, with `oidcToken`, also has that X login.
 * Deleted by `deleteScratch`.
 */
export async function scratchSubOrganization(
  label: string,
  oidcToken?: string
) {
  const rootKey = generateP256KeyPair();
  const result = await parent.createSubOrganization({
    organizationId,
    subOrganizationName: `bench-round3-check-${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    rootQuorumThreshold: 1,
    rootUsers: [
      {
        userName: "round3 check",
        apiKeys: [
          {
            apiKeyName: "round3 check root",
            publicKey: rootKey.publicKey,
            curveType: "API_KEY_CURVE_P256",
          },
        ],
        authenticators: [],
        oauthProviders: oidcToken ? [{ providerName: "X", oidcToken }] : [],
      },
    ],
    wallet: {
      walletName: "round3 check",
      accounts: [
        {
          curve: "CURVE_ED25519",
          pathFormat: "PATH_FORMAT_BIP32",
          path: "m/44'/501'/0'/0'",
          addressFormat: "ADDRESS_FORMAT_SOLANA",
        },
      ],
    },
  });
  const id = result.subOrganizationId;
  const root = client(id, rootKey);
  made.push({ id, root });
  let userId = "";
  for (let tries = 0; tries < 20 && !userId; tries++) {
    try {
      userId = (await root.getWhoami({ organizationId: id })).userId;
    } catch {
      await pause(500);
    }
  }
  return {
    id,
    root,
    rootKey,
    userId,
    wallet: result.wallet!.addresses[0] as Address,
    walletId: result.wallet!.walletId,
  };
}
export type Scratch = Awaited<ReturnType<typeof scratchSubOrganization>>;

/** Deletes every scratch sub-organization made here, with its own root key. */
export async function deleteScratch() {
  for (const { id, root } of made.splice(0)) {
    try {
      await root.deleteSubOrganization({
        organizationId: id,
        deleteWithoutExport: true,
      });
    } catch (error) {
      console.log(`note: the sub-organization ${id} stays: ${why(error)}`);
    }
  }
}
/** How many scratch sub-organizations are still to delete. */
export const scratchCount = () => made.length;

/** A session made by the root key's STAMP_LOGIN, under `profile` or read-write without one. */
export async function stampLogin(
  sub: { id: string; root: Client },
  options: { profile?: string; invalidate: boolean; seconds?: string }
) {
  const key = generateP256KeyPair();
  const madeLogin = await sub.root.stampLogin({
    organizationId: sub.id,
    publicKey: key.publicKey,
    expirationSeconds: options.seconds ?? "900",
    invalidateExisting: options.invalidate,
    ...(options.profile ? { sessionProfileId: options.profile } : {}),
  });
  const token = (madeLogin as { session?: string }).session ?? "";
  const session = client(sub.id, key);
  for (let tries = 0; tries < 20; tries++) {
    try {
      await session.getWhoami({ organizationId: sub.id });
      break;
    } catch {
      await pause(500);
    }
  }
  return { key, session, token };
}

/** An ordinary memo transaction from the wallet (version 0), unsigned, in hex: it can never land. */
export function memoTransaction(wallet: Address, text = "round3 check") {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(wallet, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash("11111111111111111111111111111111"),
          lastValidBlockHeight: 0n,
        },
        m
      ),
    (m) =>
      appendTransactionMessageInstruction(
        { programAddress: MEMO, data: new TextEncoder().encode(text) },
        m
      )
  );
  return Buffer.from(
    getTransactionEncoder().encode(compileTransaction(message))
  ).toString("hex");
}

/** "signs" or "refused: …": what `session` does with `hex`. */
export async function signs(
  session: Pick<Client, "signTransaction">,
  sub: string,
  wallet: Address,
  hex: string
) {
  try {
    await session.signTransaction({
      organizationId: sub,
      signWith: wallet,
      unsignedTransaction: hex,
      type: "TRANSACTION_TYPE_SOLANA",
    });
    return "signs";
  } catch (error) {
    return `refused: ${why(error)}`;
  }
}

/** Whether Turnkey's words are its signing quota's (the test organization's free plan runs out). */
export const overQuota = (text: string) => /allotted quota/i.test(text);
