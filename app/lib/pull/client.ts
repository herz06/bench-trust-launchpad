/**
 * Pulling liquidity in the owner's browser (docs/creator-withdrawal-model.md,
 * Pull without warning): the one action on Bench that needs the passkey.
 *
 *   pullLiquidity(input) → { status: "landed", signature }
 *                        | { status: "failed", signature }
 *                        | { status: "expired" }
 *                        | { status: "unknown", signature }
 *
 * 1. The passkey approves exactly this pull: a WebAuthn assertion over the
 *    pull's challenge (the token, the owner's pull-keys counter, an expiry
 *    about two minutes ahead).
 * 2. The transaction is built here (transactions.ts).
 * 3. The owner's wallet signs it, in this browser's Turnkey session.
 * 4. Only then does it leave for Bench: `POST /api/pull/relay`, which checks
 *    it, adds bench_payer's signature and submits it privately.
 *
 * Until step 3 nothing is asked of anyone but the passkey, and until step 4
 * nothing of Bench (the wallet's signature is Turnkey's): the owner's page
 * loaded everything a pull needs (`input`) before the owner decided, so
 * this function takes no RPC. Past `deadline` it stops before step 4.
 *
 * - "landed": the pull is on-chain.
 * - "failed": it landed and the program refused it; nothing was pulled.
 * - "expired": no block took it before its blockhash ran out; nothing
 *   happened, and a new pull needs the passkey again.
 * - "unknown": Bench couldn't read the chain in the end; the token's page
 *   shows whether it landed.
 * A refusal throws `PullRequestError`; nothing happened then either.
 *
 * Fetch, the passkey and the wallet are parameters, so tests and the
 * end-to-end test pass their own. No server-only code here.
 */
import {
  getBase64Decoder,
  getBase64Encoder,
  type Address,
  type Blockhash,
} from "@solana/kit";
import {
  approvalExpiry,
  derToLowS,
  findSigningKey,
  pullChallenge,
  RECOVERY_DELAY,
  signedMessage,
  toSignedApproval,
  type AssertionParts,
} from "../pull-keys/encoding";
import { memberSigner, type FetchLike } from "../trusted-sale/client";
import { pickTipAccount } from "./jito";
import { buildPullTransaction } from "./transactions";

export type { FetchLike };

/** `GET /api/pull/config`, as a page loads it with everything else. */
export type PullPageConfig = {
  programId: Address;
  benchPayer: Address;
  /** The passkeys' relying party and Bench's origin. */
  rpId: string;
  origin: string;
  /** What a pull tips where pulls go through Jito, in lamports; null elsewhere. */
  tip: { lamports: string } | null;
};

/** The owner's pull keys as their account has them (`["pull_keys", owner]`). */
export type PullKeysState = {
  /** The registered keys (compressed P-256, 33 bytes each). */
  keys: readonly Uint8Array[];
  /** Increases with every pull and every key change: an approval names it. */
  counter: bigint;
  /** A pending recovery's replacement key and when it started (Unix seconds); 0 when none is pending. */
  recoveryKey: Uint8Array;
  recoveryStartedAt: bigint;
};

/** Everything a pull is built from, loaded before the owner decides. */
export type PullInput = {
  config: PullPageConfig;
  /** The owner's wallet, their token and its pool (from the launch record). */
  owner: Address;
  mint: Address;
  pool: Address;
  pullKeys: PullKeysState;
  /** A recent blockhash: the pull can land for about a minute after it. */
  lifetime: { blockhash: Blockhash; lastValidBlockHeight: bigint };
};

/** Where a pull stands: the passkey and the transaction, the wallet's signature, Bench's relay. */
export type PullStage = "preparing" | "signing" | "confirming";

/**
 * How long Bench's relay gets to answer: it submits the pull for up to
 * three minutes (pull-submitter.ts) before it answers. Past this the page
 * gives up waiting; the pull may still land.
 */
export const PULL_RELAY_TIMEOUT_MS = 240_000;

export type PullClientDeps = {
  fetch?: FetchLike;
  /** Told as each stage begins, for the page's pop-up. Nothing is asked of anyone before "confirming". */
  onStage?: (stage: PullStage) => void;
  /** Default: PULL_RELAY_TIMEOUT_MS. */
  timeouts?: { relayMs?: number };
  /**
   * Milliseconds: what the pull is built from (its blockhash above all) is
   * good until then. Past it, after the passkey or after the wallet's
   * signature, the pull stops before anything reaches Bench (`too_slow`).
   */
  deadline?: number;
  /** Default: this browser's passkeys (WebAuthn), for Bench's relying party. */
  approve?: (request: {
    rpId: string;
    challenge: Uint8Array;
  }) => Promise<AssertionParts>;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
  /** Milliseconds; tests inject. */
  now?: () => number;
  /** Picks Jito's tip account; tests inject. */
  random?: () => number;
};

/** Bench refused or failed the request, or the passkey isn't one of the owner's: the code and message. */
export class PullRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "PullRequestError";
  }
}

export type PullOutcome =
  | { status: "landed"; signature: string }
  | { status: "failed"; signature: string }
  | { status: "expired" }
  | { status: "unknown"; signature: string };

/**
 * The keys an approval may come from at `nowSeconds`: the registered ones,
 * or, once a recovery's seven days have passed, its replacement alone (the
 * program applies a matured recovery before it checks an approval).
 */
export function usablePullKeys(
  pullKeys: PullKeysState,
  nowSeconds: bigint
): readonly Uint8Array[] {
  const matured =
    pullKeys.recoveryStartedAt !== 0n &&
    nowSeconds >= pullKeys.recoveryStartedAt + BigInt(RECOVERY_DELAY);
  return matured ? [pullKeys.recoveryKey] : pullKeys.keys;
}

/** Signs with the member's Turnkey wallet, in this browser's signing session. */
async function signWithTurnkeySession(wire: string): Promise<string> {
  const { signWithTurnkey } = await import("../turnkey/client");
  const signed = await signWithTurnkey(
    // The transaction's one signer besides its fee payer, Bench's payer.
    memberSigner(wire),
    getBase64Encoder().encode(wire)
  );
  return getBase64Decoder().decode(signed);
}

/** Asks this browser's passkeys for the approval. */
async function approveWithBrowserPasskey(request: {
  rpId: string;
  challenge: Uint8Array;
}): Promise<AssertionParts> {
  const { approveWithPasskey } = await import("../pull-keys/webauthn");
  return approveWithPasskey(request);
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** Relays the signed pull and reads Bench's answer. */
async function relay(
  fetchImpl: FetchLike,
  transaction: string,
  timeoutMs: number
): Promise<PullOutcome> {
  let response;
  try {
    response = await fetchImpl("/api/pull/relay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction }),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new PullRequestError(
      "request_failed",
      "Bench didn't answer, so the pull may still land",
      0
    );
  }
  const json = (await response.json().catch(() => null)) as {
    status?: string;
    signature?: string;
    error?: { code?: string; message?: string; logs?: string[] };
  } | null;
  if (!response.ok)
    throw new PullRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      json?.error?.logs
    );
  if (json?.status === "expired") return { status: "expired" };
  if (
    (json?.status === "landed" ||
      json?.status === "failed" ||
      json?.status === "unknown") &&
    typeof json.signature === "string"
  )
    return { status: json.status, signature: json.signature };
  throw new PullRequestError(
    "request_failed",
    "Bench's answer can't be read",
    0
  );
}

/**
 * Pulls the owner's liquidity: the passkey's approval, the transaction, the
 * wallet's signature, then the relay. See the top of this file.
 */
export async function pullLiquidity(
  input: PullInput,
  deps: PullClientDeps = {}
): Promise<PullOutcome> {
  const nowMs = (deps.now ?? Date.now)();
  const { config } = input;

  // 1. The passkey, over this pull's challenge.
  deps.onStage?.("preparing");
  const expiresAt = approvalExpiry(nowMs);
  const challenge = pullChallenge(
    config.programId,
    input.mint,
    input.pullKeys.counter,
    expiresAt
  );
  const assertion = await (deps.approve ?? approveWithBrowserPasskey)({
    rpId: config.rpId,
    challenge,
  });
  // Which of the owner's keys signed: the assertion doesn't say.
  const key = await findSigningKey(
    usablePullKeys(input.pullKeys, BigInt(Math.floor(nowMs / 1000))),
    derToLowS(assertion.signatureDer),
    signedMessage(assertion.authenticatorData, assertion.clientDataJSON)
  );
  if (!key)
    throw new PullRequestError(
      "unknown_passkey",
      "This passkey isn't one of your pull keys",
      0
    );
  const approval = toSignedApproval({
    publicKey: key,
    assertion,
    challenge,
    origin: config.origin,
    expiresAt,
  });

  // 2. The pull itself, with Jito's tip where pulls go through Jito.
  const unsigned = await buildPullTransaction(
    {
      programId: config.programId,
      benchPayer: config.benchPayer,
      owner: input.owner,
      mint: input.mint,
      pool: input.pool,
      lifetime: input.lifetime,
      tip: config.tip
        ? {
            tipAccount: pickTipAccount(deps.random),
            lamports: BigInt(config.tip.lamports),
          }
        : null,
    },
    approval
  );

  // What it is built from must still be fresh: nothing has reached Bench yet.
  const inTime = () => {
    if (deps.deadline !== undefined && (deps.now ?? Date.now)() > deps.deadline)
      throw new PullRequestError(
        "too_slow",
        "The pull took longer to approve than what it is built from lasts, so nothing was sent",
        0
      );
  };
  inTime();

  // 3. The wallet; 4. Bench, the first request this pull makes.
  deps.onStage?.("signing");
  const signed = await (deps.signTransaction ?? signWithTurnkeySession)(
    unsigned
  );
  inTime();
  deps.onStage?.("confirming");
  return relay(
    deps.fetch ?? defaultFetch,
    signed,
    deps.timeouts?.relayMs ?? PULL_RELAY_TIMEOUT_MS
  );
}
