/**
 * Pulling liquidity in the owner's browser (docs/creator-withdrawal-model.md,
 * Pull without warning): the one action on Bench that needs the passkey.
 *
 *   pullLiquidity(input) → { status: "landed", signature }
 *                        | { status: "failed", signature }
 *                        | { status: "expired" }
 *                        | { status: "unknown", signature }
 *
 * 0. The pull's rent is lent by Bench's payer as the program's settings
 *    name it, which the page read from the chain with the rest
 *    (`input.benchPayer`, ../chain/global.ts; the second review's H-37),
 *    never by whoever Bench's config names: where the two differ, or the
 *    settings couldn't be read, the pull stops here (`wrong_payer`,
 *    `settings_unread`).
 *    The program pays a pull's SOL only into a plain wallet
 *    (../chain/plain-wallet.ts; the audit's finding S003, 2026-11-26): into
 *    any other it pays nothing, and the SOL stays in the token's SOL vault.
 *    Where the page's read found the owner's wallet isn't one any more, the
 *    pull stops here, before the passkey is asked (`wallet_not_plain`). The
 *    owner's wallet also pays the pull's fee and, where pulls go through
 *    Jito, its tip (decided 2026-11-13). Where the page's read found it
 *    holding less than that and its rent minimum, the pull stops here too
 *    (`wallet_short`).
 * 1. The passkey approves exactly this pull: a WebAuthn assertion over the
 *    pull's challenge (the token, the owner's pull-keys counter, an expiry
 *    four minutes after the chain's clock as the page read it).
 * 2. The transaction is built here (transactions.ts).
 * 3. The owner's wallet signs it, in this browser's Turnkey session, as
 *    the transaction's fee payer.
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
import { buildPullTransactionFor } from "../amm/pull";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import { formatSolExact } from "../money";
import {
  approvalExpiry,
  approvalStart,
  derToLowS,
  findSigningKey,
  pullChallenge,
  RECOVERY_DELAY,
  signedMessage,
  toSignedApproval,
  type AssertionParts,
} from "../pull-keys/encoding";
import type { FetchLike } from "../trusted-sale/client";
import { pickTipAccount } from "./jito";
import { pullWalletNeeds } from "./transactions";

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
  /**
   * The chain's clock when the blockhash was read (the Clock sysvar, Unix
   * seconds): the approval's expiry counts from it, never from this
   * device's clock, which may be minutes off.
   */
  chainTime: bigint;
  /** What the owner's wallet held then, in lamports: it pays the pull's fee and tip. */
  walletLamports: bigint;
  /**
   * Whether the owner's wallet was a plain wallet then: an account of the
   * System Program without data (../chain/plain-wallet.ts). The program
   * pays a pull's SOL into no other; it stays in the token's SOL vault.
   */
  walletPlain: boolean;
  /** The rent minimum of a wallet on the cluster: the owner's must keep it. */
  walletMinimum: bigint;
  /**
   * Bench's payer as the program's global settings name it, read from the
   * chain with the rest (chain.ts: loadPullInput; ../chain/global.ts): the
   * only key that may lend the pull's rent (the second review's H-37). Null
   * or missing where the settings couldn't be read or name none: then
   * nothing is pulled.
   */
  benchPayer?: Address | null;
  /**
   * The pool's accounts as the token's DLMM Pro record names them
   * (`["dlmm_pool", mint]`), which its pull names.
   */
  dlmm: DlmmPoolAccounts;
};

/** Where a pull stands: the passkey and the transaction, the wallet's signature, Bench's relay. */
export type PullStage = "preparing" | "signing" | "confirming";

/**
 * How long Bench's relay gets to answer: it answers within its route's
 * 120 seconds (pull-relay.ts: PULL_RELAY_BUDGET_MS, 110 of them, since the
 * second review's H-33), and this leaves a margin for the way there and
 * back. Past this the page gives up waiting; the pull may still land.
 */
export const PULL_RELAY_TIMEOUT_MS = 130_000;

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
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction), as the owner. */
  signTransaction?: (wire: string) => Promise<string>;
  /**
   * Milliseconds, for `deadline`, and to hold the chain's clock to this
   * device's: the approval's expiry counts from the earlier of the two
   * (`input.chainTime`; ../pull-keys/encoding.ts: approvalStart). Tests
   * inject.
   */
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

/** What a pull tips by the page's config, in lamports: nothing where pulls don't go through Jito. */
export function pullTipLamports(config: PullPageConfig): bigint {
  return config.tip ? BigInt(config.tip.lamports) : 0n;
}

/** The least the owner's wallet must hold for a pull from `input` (transactions.ts: pullWalletNeeds). */
export function walletNeedsFor(input: PullInput): bigint {
  return pullWalletNeeds({
    walletMinimum: input.walletMinimum,
    tipLamports: pullTipLamports(input.config),
  });
}

/** Signs with the member's Turnkey wallet, in this browser's signing session: the owner's, the pull's fee payer. */
async function signWithTurnkeySession(
  wire: string,
  owner: Address
): Promise<string> {
  const { signWithTurnkey } = await import("../turnkey/client");
  const signed = await signWithTurnkey(owner, getBase64Encoder().encode(wire));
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

/**
 * Relays the signed pull and reads Bench's answer. With it, its blockhash's
 * last valid block height as this page read it: the relay decides by it
 * that the pull can't land any more (the second review's H-17).
 */
async function relay(
  fetchImpl: FetchLike,
  transaction: string,
  lastValidBlockHeight: bigint,
  timeoutMs: number
): Promise<PullOutcome> {
  let response;
  try {
    response = await fetchImpl("/api/pull/relay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        transaction,
        lastValidBlockHeight: lastValidBlockHeight.toString(),
      }),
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
  const { config } = input;

  // 0. Bench's payer as the chain names it lends the rent, and none other:
  //    a config that names another key is refused before the passkey.
  const benchPayer = input.benchPayer ?? null;
  if (!benchPayer)
    throw new PullRequestError(
      "settings_unread",
      "Bench's settings can't be read from the chain, so the pull can't be built",
      0
    );
  if (benchPayer !== config.benchPayer)
    throw new PullRequestError(
      "wrong_payer",
      "Bench's config names another payer than the program's settings do, so nothing is pulled",
      0
    );

  // A pull that would pay the owner nothing, or that their wallet can't pay
  // for: nothing is asked of anyone.
  if (!input.walletPlain)
    throw new PullRequestError(
      "wallet_not_plain",
      "Your wallet can't receive SOL from Bench any more: a pull's SOL would stay in your token's vault",
      0
    );
  const needs = walletNeedsFor(input);
  if (input.walletLamports < needs)
    throw new PullRequestError(
      "wallet_short",
      `Your wallet needs at least ${formatSolExact(needs)} to pull: the network fee${config.tip ? " and Jito's tip are" : " is"} paid from it`,
      0
    );

  // 1. The passkey, over this pull's challenge, its expiry counted from the
  //    earlier of the chain's clock and this device's (N-20).
  deps.onStage?.("preparing");
  const start = approvalStart(
    input.chainTime,
    BigInt(Math.floor((deps.now ?? Date.now)() / 1000))
  );
  if (start === null)
    throw new PullRequestError(
      "clock_behind",
      "This device's clock is behind the network's. Set it to the right time, then pull again.",
      0
    );
  const expiresAt = approvalExpiry(start);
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
    usablePullKeys(input.pullKeys, input.chainTime),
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
  const unsigned = await buildPullTransactionFor(
    {
      programId: config.programId,
      // As the chain names it (above), not as Bench's config does.
      benchPayer,
      owner: input.owner,
      venue: { amm: "dlmm", mint: input.mint, pool: input.pool },
      dlmm: input.dlmm,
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
  const signed = await (
    deps.signTransaction ??
    ((wire: string) => signWithTurnkeySession(wire, input.owner))
  )(unsigned);
  inTime();
  deps.onStage?.("confirming");
  return relay(
    deps.fetch ?? defaultFetch,
    signed,
    input.lifetime.lastValidBlockHeight,
    deps.timeouts?.relayMs ?? PULL_RELAY_TIMEOUT_MS
  );
}
