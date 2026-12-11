import "server-only";
import {
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";
import { getTokenSize } from "@solana-program/token";
import {
  BENCH_ERROR__NOTHING_TO_CLAIM,
  BENCH_ERROR__OWNER_BELOW_RENT,
  BENCH_ERROR__OWNER_HAS_DATA,
  BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED,
  BENCH_PROGRAM_ADDRESS,
  SalePhase,
} from "../../generated/bench";
import { CLAIM_MIN_PAYOUT_LAMPORTS, claimRefusal } from "../claim-fees/preview";
import {
  buildClaimFeesTransactionFor,
  CLAIM_FEES_DISCRIMINATORS,
} from "../amm/fees";
import type { PullVenue } from "../amm/pull";
import { RetiredTokenError } from "../amm/venue";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import { DLMM_ACTION_DISABLED } from "../dlmm/program";
import type { MessageSigner } from "./bench-payer";
import { readFeeState, type FeeState } from "./fee-chain";
import { readTokenState } from "./launch-chain";
import type { PayerBudget } from "./payer-budget";
import { confirmTimeLeft } from "./relay-rpc";
import { readTokenVenue } from "./token-venue";
import { decodeV1Message, decodeWireTransaction } from "../chain/v1-message";
import { LAMPORTS_PER_SIGNATURE, type AccountReader } from "./token-chain";

/**
 * The owner claims their trading fees with one signature
 * (docs/creator-withdrawal-model.md, Requirement 5 and Who pays;
 * docs/connections-and-approvals.md §7.1):
 *
 * - `prepareClaimFees` reads what a claim would pay right now. It refuses,
 *   before the owner signs anything, a claim the program would refuse (no
 *   live token, nothing to pay, a wallet that can't take the payout: one
 *   that isn't a plain wallet any more, or would end below its rent
 *   minimum) and one Bench doesn't pay for (a payout below the fee,
 *   bench_payer too low).
 *   Then it builds the unsigned version 1 transaction `[dlmm_claim_fees]`:
 *   bench_payer is the fee payer and lends the wrapped-SOL account's rent,
 *   the owner's wallet is the other signer, on a recent blockhash. It
 *   simulates it and answers it with what it would pay.
 * - The owner signs it in their browser with their Turnkey wallet. A claim
 *   needs no passkey.
 * - `relayClaimFees` trusts nothing from prepare. It builds the claim again
 *   for the member's own wallet and token, on the blockhash the message
 *   names, and takes only a message that is the same byte for byte, with the
 *   member's valid signature. It reads the payout again, simulates the claim
 *   as the member sent it, and only then adds bench_payer's signature, sends
 *   and confirms.
 *
 * Nothing is kept: a claim runs on a recent blockhash, and one that didn't
 * land is simply made again. The program needs no signature of Bench's for a
 * claim (any fee payer will do), so none of this can keep an owner from
 * their fees.
 *
 * Nothing here logs, and refusals name no wallet, member or token.
 */

/** The claim's fee: two signatures, bench_payer's and the owner's. Prepare sets no priority fee. */
export const CLAIM_FEES_FEE_LAMPORTS = 2n * LAMPORTS_PER_SIGNATURE;

/**
 * The smallest payout Bench relays a claim for: the fee Bench pays for it.
 * It is in ../claim-fees/preview.ts with the rule it belongs to, which an
 * owner's page uses too.
 */
export { CLAIM_MIN_PAYOUT_LAMPORTS };

/** The signed-in member, from Bench's session. */
export type ClaimFeesMember = { id: string };

/** The RPC calls a claim makes; tests replace them. */
export type ClaimFeesRpc = {
  /** At "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: bigint;
  }>;
  /**
   * Without signature checks: prepare simulates the unsigned claim, the relay
   * the one only the member has signed. At "confirmed".
   */
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
  }>;
  /** skipPreflight: simulated just before. */
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
  /**
   * Waits until the signature is confirmed and answers the error it landed
   * with, if any. Throws if it isn't seen in time: its own limit, or
   * `timeoutMs` where that is shorter.
   */
  confirm(
    signature: Signature,
    options?: { timeoutMs?: number }
  ): Promise<{ err: unknown }>;
};

/**
 * How long a relayed claim may take until its confirmation ends: its route
 * allows 90 seconds (app/api/claim-fees/relay/route.ts). The reads, the
 * simulation and the send each have a limit of their own (relay-rpc.ts,
 * token-chain.ts: createAccountReader), and the confirmation is given what
 * is left (confirmTimeLeft), so the relay answers within the route's time
 * (the second review's H-33).
 */
export const CLAIM_RELAY_BUDGET_MS = 80_000;

export type ClaimFeesDependencies = {
  /** Reads the chain at "confirmed" (token-chain.ts: createAccountReader). */
  accounts: AccountReader;
  /** The member's own wallet, decrypted from their row (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Rate limit per member (claim-fees-runtime.ts). */
  allow?(memberId: string): boolean;
  /**
   * One relayed claim per member at a time (claim-fees-runtime.ts): `begin`
   * answers false while an earlier one of theirs hasn't ended, and `end`
   * releases it. Claims posted at once would all pass the same simulation,
   * and all but one would land with nothing to pay, each at Bench's fee.
   */
  inFlight?: {
    begin(memberId: string): boolean;
    end(memberId: string): void;
  };
  /** Fee payer of every relayed claim; signs in the relay only, after the simulation. */
  benchPayer: MessageSigner;
  /**
   * Bench's payer budget (payer-budget.ts; the verification round's N-07):
   * a relayed claim's fee is asked of the day's total for claims and the
   * owner's own amount, once the simulation has passed and before Bench's
   * payer signs (`over_budget`). The program asks for no signature of
   * Bench's, so the owner can still claim with their own fee payer.
   * Without it (tests), nothing is asked.
   */
  payerBudget?: Pick<PayerBudget, "reserve">;
  rpc: ClaimFeesRpc;
  programAddress?: Address;
  /** Milliseconds, for the relay's budget (CLAIM_RELAY_BUDGET_MS); tests inject. */
  nowMs?: () => number;
};

export type ClaimFeesErrorCode =
  | "signed_out"
  | "rate_limited"
  /** An earlier claim of the member's is still on its way through the relay. */
  | "claim_pending"
  | "no_wallet"
  /** The member has no token on-chain: it opens with their first connection. */
  | "no_token"
  /** The token hasn't launched: there are no fees yet. */
  | "not_live"
  /** A retired token (app/lib/amm/venue.ts: RetiredTokenError): its fees can't be claimed here. */
  | "retired"
  /**
   * The owner's wallet isn't a plain wallet any more (../chain/plain-
   * wallet.ts): the program pays a claim into none other (its
   * `OwnerNotSystemOwned` and `OwnerHasData`; the audit's finding S003,
   * 2026-11-26). The fees stay where they are.
   */
  | "owner_not_wallet"
  /** No fees, and nothing waiting for the owner (the program's `NothingToClaim`). */
  | "nothing_to_claim"
  /** The payout would leave the owner's wallet below its rent minimum (the program's `OwnerBelowRent`). */
  | "owner_below_rent"
  /** The payout is below CLAIM_MIN_PAYOUT_LAMPORTS: Bench's policy, not the program's. */
  | "below_minimum"
  /**
   * DLMM Pro only: DLMM Pro opened the token's pool to everyone, and nothing
   * waits for the owner in the token's SOL vault, which is all the program
   * pays out of such a pool. Said from the relay's own read of the pool,
   * never from a refusal of the program's.
   */
  | "claims_ended"
  /**
   * DLMM Pro only: Meteora's switch over the whole of DLMM Pro has a group a
   * claim needs off (app/lib/dlmm/circuit-breaker.ts), and DLMM Pro refuses
   * every claim until it is on again. Said from the relay's own read of the
   * switch, or from DLMM Pro's own refusal in simulation (`ActionDisabled`,
   * by its name as Anchor logs it).
   */
  | "claims_paused"
  /** bench_payer holds too little to lend the rent and pay the fee. */
  | "payer_low"
  /** Bench's payer has paid for as many claims as its budget allows today, or the owner's own share of it (N-07). */
  | "over_budget"
  | "bad_transaction"
  | "not_own_wallet"
  | "simulation_failed"
  /** The claim landed, and the program refused it: nothing was paid. */
  | "claim_failed"
  /** The claim was sent and wasn't seen to land in time. It may still land. */
  | "not_confirmed"
  /** The chain or the RPC didn't answer, or the claim couldn't be sent. */
  | "send_failed";

/** HTTP statuses for the routes. */
export const CLAIM_FEES_STATUS: Record<ClaimFeesErrorCode, number> = {
  signed_out: 401,
  rate_limited: 429,
  claim_pending: 409,
  no_wallet: 403,
  no_token: 404,
  not_live: 409,
  retired: 410,
  owner_not_wallet: 409,
  nothing_to_claim: 409,
  owner_below_rent: 409,
  below_minimum: 409,
  claims_ended: 409,
  claims_paused: 503,
  payer_low: 503,
  over_budget: 503,
  bad_transaction: 400,
  not_own_wallet: 403,
  simulation_failed: 422,
  claim_failed: 409,
  not_confirmed: 504,
  send_failed: 502,
};

export class ClaimFeesError extends Error {
  readonly status: number;
  constructor(
    readonly code: ClaimFeesErrorCode,
    message: string,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "ClaimFeesError";
    this.status = CLAIM_FEES_STATUS[code];
  }
}

/** The unsigned claim, and what it would pay: decimal strings of lamports. */
export type PreparedClaimFees = {
  /** Base64 wire bytes with empty signatures. */
  transaction: string;
  payout: {
    /** What the claim pays into the owner's wallet. */
    owner: string;
    /** Bench's half of the fees the claim takes out of the position. */
    bench: string;
  };
};

/** The claim is on-chain: the owner is paid. */
export type ClaimFeesResult = { status: "claimed"; signature: Signature };

const badTransaction = (message: string) =>
  new ClaimFeesError("bad_transaction", message);

const chainUnread = () =>
  new ClaimFeesError("send_failed", "The chain couldn't be read");

const nothingToClaim = () =>
  new ClaimFeesError(
    "nothing_to_claim",
    "There is nothing to claim right now: no fees, and nothing waiting for you"
  );

const claimsEnded = () =>
  new ClaimFeesError(
    "claims_ended",
    "Your pool was opened to everyone: fees can no longer be claimed"
  );

const claimsPaused = () =>
  new ClaimFeesError(
    "claims_paused",
    "Fee claims are paused at Meteora right now: your fees keep adding up and can be claimed once it reopens"
  );

const ownerNotWallet = () =>
  new ClaimFeesError(
    "owner_not_wallet",
    "Your wallet can't receive SOL from Bench any more: it isn't a plain wallet now, so the program refuses a claim into it. Your fees stay where they are"
  );

const ownerBelowRent = () =>
  new ClaimFeesError(
    "owner_below_rent",
    "This claim would leave your wallet below its rent minimum, which Solana refuses: claim again once more has collected"
  );

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

// ---------------------------------------------------------------- the chain

async function ownWallet(
  member: ClaimFeesMember | null,
  deps: Pick<ClaimFeesDependencies, "allow" | "memberWallet">
): Promise<Address> {
  if (!member) throw new ClaimFeesError("signed_out", "Sign in first");
  if (deps.allow && !deps.allow(member.id))
    throw new ClaimFeesError(
      "rate_limited",
      "Too many requests; try again in a few minutes"
    );
  const wallet = await deps.memberWallet(member.id);
  if (!wallet)
    throw new ClaimFeesError("no_wallet", "Your wallet can't be read");
  return wallet;
}

/**
 * The token of a wallet and its pool, as the chain has them, and its
 * pool's accounts from the token's DLMM Pro record.
 */
type LiveToken = {
  mint: Address;
  pool: Address;
  dlmm: DlmmPoolAccounts;
};

/** The token's venue as the claim's builders take it (app/lib/amm/fees.ts). */
function venueOfToken(token: LiveToken): PullVenue {
  return {
    venue: { amm: "dlmm", mint: token.mint, pool: token.pool },
    dlmm: token.dlmm,
  };
}

/**
 * The live token of `wallet` and the pool in its launch record. Refuses a
 * wallet without a token, and a token that hasn't launched.
 */
async function readLiveToken(
  wallet: Address,
  deps: Pick<ClaimFeesDependencies, "accounts">,
  programAddress: Address
): Promise<LiveToken> {
  let state, live;
  try {
    state = await readTokenState(deps.accounts, wallet, programAddress);
    live =
      state && state.phase === SalePhase.Live
        ? await readTokenVenue(deps.accounts, state.mint, programAddress)
        : null;
  } catch (error) {
    if (error instanceof RetiredTokenError)
      throw new ClaimFeesError(
        "retired",
        "This token was retired when Bench moved to DLMM Pro: its fees can't be claimed here any more"
      );
    throw chainUnread();
  }
  if (!state)
    throw new ClaimFeesError(
      "no_token",
      "You have no token yet: it opens with your first connection"
    );
  if (!live)
    throw new ClaimFeesError(
      "not_live",
      "Your token hasn't launched: there are no fees to claim yet"
    );
  return {
    mint: state.mint,
    pool: live.record.pool,
    dlmm: live.dlmm.accounts,
  };
}

/**
 * What a claim would pay right now. Refuses, with nothing signed or paid for:
 * - what `dlmm_claim_fees` itself refuses (instructions/dlmm/fees.rs): a
 *   wallet that isn't a plain wallet any more (by its program and data, as
 *   read here), a payout of nothing, and one that would leave the owner's
 *   wallet below its rent minimum;
 * - what Bench doesn't relay: a payout below the fee Bench pays for it, and
 *   any claim while bench_payer can't lend the wrapped-SOL account's rent
 *   and pay the fee. The rent comes back inside the instruction, so the fee
 *   is all a claim costs bench_payer.
 *
 * A pool DLMM Pro opened earns the owner no more fees: the program's claim
 * of it makes no call into the pool and pays only what waits in the token's
 * SOL vault, with the same instruction, accounts and rent lent as any
 * other claim. So it is relayed by the same rules while something waits,
 * and refused as "claims_ended" where nothing does. Any other is refused as
 * "claims_paused" while Meteora's switch over the whole of DLMM Pro has a
 * group a claim needs off: DLMM Pro would refuse it.
 */
async function readPayout(
  wallet: Address,
  token: LiveToken,
  deps: Pick<ClaimFeesDependencies, "accounts" | "benchPayer">,
  programAddress: Address
): Promise<FeeState> {
  let fees, ownerAccount, payerAccount, lentRent;
  try {
    [fees, ownerAccount, payerAccount, lentRent] = await Promise.all([
      readFeeState(
        deps.accounts,
        { owner: wallet, mint: token.mint, pool: token.pool, dlmm: token.dlmm },
        programAddress
      ),
      deps.accounts.getAccount(wallet),
      deps.accounts.getAccount(deps.benchPayer.address),
      deps.accounts.minimumBalance(getTokenSize()),
    ]);
  } catch {
    throw chainUnread();
  }
  // A pool DLMM Pro opened, with nothing waiting: nothing is left to claim.
  // Its fees read as none, so `owner` is what waits.
  if (fees.opened && fees.owner === 0n) throw claimsEnded();
  if (fees.claimsPaused) throw claimsPaused();
  // The rule an owner's page shows its reason by (preview.ts): the wallet
  // by its program and data, then what it holds.
  const refusal = claimRefusal(fees.owner, ownerAccount, fees.rentMinimum);
  if (refusal === "owner_not_wallet") throw ownerNotWallet();
  if (refusal === "nothing_to_claim") throw nothingToClaim();
  if (refusal === "owner_below_rent") throw ownerBelowRent();
  if (refusal === "below_minimum")
    throw new ClaimFeesError(
      "below_minimum",
      "There is less to claim than the 0.00001 SOL fee Bench pays for a claim: claim again once more has collected"
    );
  if ((payerAccount?.lamports ?? 0n) < lentRent + CLAIM_FEES_FEE_LAMPORTS)
    throw new ClaimFeesError(
      "payer_low",
      "Bench can't pay for claims right now; try again later"
    );
  return fees;
}

// ---------------------------------------------------------------- the simulation

/**
 * The number of the program error a transaction failed with, from its
 * `{ InstructionError: [index, { Custom: number }] }`; null for any other
 * failure. Kit's RPC hands every integer over as a bigint, a test as a
 * number: both are read.
 */
function customError(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const instructionError = (err as { InstructionError?: unknown })
    .InstructionError;
  if (!Array.isArray(instructionError)) return null;
  const reason: unknown = instructionError[1];
  if (typeof reason !== "object" || reason === null) return null;
  const custom = (reason as { Custom?: unknown }).Custom;
  return typeof custom === "number" || typeof custom === "bigint"
    ? Number(custom)
    : null;
}

/**
 * Simulates a claim, signed or not, and refuses one that fails.
 *
 * The chain may have moved on since the payout was read. A collection of
 * Bench's in between changes the fees but not what the owner gets, so the
 * claim still goes through; a pull in between pays everything out. What the
 * program then refuses comes back under the codes `readPayout` uses for it.
 * One exception: an opened pool whose last waiting lamports another claim
 * paid out between the relay's read and the simulation reads as
 * "nothing_to_claim" here, where `readPayout` would have said
 * "claims_ended"; the page's next read says so.
 * `UnexpectedDlmmPool` is none of them: the program pays out what waits in
 * an opened pool's SOL vault, so it refuses a claim that way only where the
 * pool doesn't read as the token's for another reason. It comes back as any
 * other refusal in simulation ("simulation_failed": nothing was sent),
 * never as "claims_ended", which only the relay's own read of the pool says.
 * A claim calls DLMM Pro, the SPL Token program and the System Program. DLMM
 * Pro's own errors end at 6055 (its interface file; at 6050 before DLMM Pro
 * 0.2.0), and the other two's are far below, so today these numbers (6071
 * and 6072) are Bench's; a later version or AMM could reach them. So where the simulation's logs are there, they must also name the
 * error as Anchor logs Bench's.
 *
 * Meteora's switch over the whole of DLMM Pro, switched off since the read,
 * comes back as "claims_paused": DLMM Pro's `ActionDisabled`, 6053, which
 * is also the number of one of Bench's own errors, so it is read only by
 * its name and its number together, as Anchor logs DLMM Pro's errors too.
 * A wallet that isn't plain any more (`OwnerNotSystemOwned`, 6028, and
 * `OwnerHasData`, 6029: the claim's checks of its accounts, before any call
 * into DLMM Pro) comes back as "owner_not_wallet", where the wallet changed
 * after `readPayout` read it. These two numbers lie among DLMM Pro's own, so
 * they are read only by their name and their number together, as Anchor
 * logs Bench's errors: a simulation without logs that fails with one of
 * them is any other refusal ("simulation_failed").
 */
async function simulateClaim(
  transaction: Base64EncodedWireTransaction,
  deps: Pick<ClaimFeesDependencies, "rpc">
): Promise<void> {
  let simulation;
  try {
    simulation = await deps.rpc.simulate(transaction);
  } catch {
    throw new ClaimFeesError(
      "send_failed",
      "The RPC didn't answer the simulation"
    );
  }
  if (!simulation.err) return;
  const refusal = customError(simulation.err);
  const { logs } = simulation;
  /** Bench's own error, by its number and, where there are logs, its name. */
  const refusedWith = (name: string, code: number) =>
    refusal === code &&
    (!logs ||
      logs.some((line) =>
        line.includes(`Error Code: ${name}. Error Number: ${code}.`)
      ));
  /** Bench's own error by its name and its number together: for the numbers DLMM Pro's errors share. */
  const loggedAs = (name: string, code: number) =>
    refusal === code &&
    !!logs?.some((line) =>
      line.includes(`Error Code: ${name}. Error Number: ${code}.`)
    );
  if (
    loggedAs("OwnerNotSystemOwned", BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED) ||
    loggedAs("OwnerHasData", BENCH_ERROR__OWNER_HAS_DATA)
  )
    throw ownerNotWallet();
  if (loggedAs("ActionDisabled", DLMM_ACTION_DISABLED)) throw claimsPaused();
  if (refusedWith("NothingToClaim", BENCH_ERROR__NOTHING_TO_CLAIM))
    throw nothingToClaim();
  if (refusedWith("OwnerBelowRent", BENCH_ERROR__OWNER_BELOW_RENT))
    throw ownerBelowRent();
  throw new ClaimFeesError(
    "simulation_failed",
    "The claim failed in simulation",
    simulation.logs ?? undefined
  );
}

// ---------------------------------------------------------------- prepare

/**
 * Builds the unsigned claim for the signed-in member's own token: the
 * token, then what the claim would pay and bench_payer's balance, then
 * `[dlmm_claim_fees]` on a recent blockhash, simulated. Returns base64 wire bytes
 * with empty signatures, and the payout as the chain stood. Nothing is
 * reserved or stored.
 */
export async function prepareClaimFees(
  member: ClaimFeesMember | null,
  deps: ClaimFeesDependencies
): Promise<PreparedClaimFees> {
  const wallet = await ownWallet(member, deps);
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;

  const token = await readLiveToken(wallet, deps, programAddress);
  const fees = await readPayout(wallet, token, deps, programAddress);

  let lifetime;
  try {
    lifetime = await deps.rpc.latestBlockhash();
  } catch {
    throw new ClaimFeesError(
      "send_failed",
      "The RPC didn't answer with a blockhash"
    );
  }
  const transaction = getBase64EncodedWireTransaction(
    await buildClaimFeesTransactionFor(
      {
        benchPayer: deps.benchPayer.address,
        owner: wallet,
        ...venueOfToken(token),
        lifetime: {
          blockhash: lifetime.blockhash as Blockhash,
          lastValidBlockHeight: lifetime.lastValidBlockHeight,
        },
      },
      programAddress
    )
  );
  await simulateClaim(transaction, deps);
  return {
    transaction,
    payout: { owner: fees.owner.toString(), bench: fees.bench.toString() },
  };
}

// ---------------------------------------------------------------- the relay

/**
 * Whether the message carries a `dlmm_claim_fees` of Bench's program for another
 * wallet than `wallet`: the owner is the instruction's second account.
 */
function claimsForAnotherWallet(
  compiled: Parameters<typeof decompileTransactionMessage>[0],
  wallet: Address,
  programAddress: Address
): boolean {
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    return false;
  }
  return message.instructions.some((instruction) => {
    const owner = instruction.accounts?.[1]?.address;
    return (
      instruction.programAddress === programAddress &&
      CLAIM_FEES_DISCRIMINATORS.some((discriminator) =>
        sameBytes(instruction.data ?? new Uint8Array(), discriminator)
      ) &&
      owner !== undefined &&
      owner !== wallet
    );
  });
}

/**
 * Checks that `transaction` is exactly the claim Bench prepares for the
 * member's own wallet and token. Bench builds the whole message again, from
 * the wallet, the token, its pool and the blockhash the message names, and
 * the two must be the same byte for byte. That settles everything about it:
 * the version, the fee payer, the budget (and that it carries no priority
 * fee), the one instruction, and every account, role and order. Only the
 * blockhash is the message's own.
 *
 * What is read before the comparison only gives a clearer refusal: no
 * message passes without it.
 */
async function checkClaimFeesTransaction(
  transaction: Transaction,
  expected: {
    wallet: Address;
    benchPayer: Address;
    token: LiveToken;
    programAddress: Address;
  }
): Promise<void> {
  const { wallet, benchPayer, token, programAddress } = expected;
  // A version 1 message a cluster reads as kit does, or nothing
  // (../chain/v1-message.ts: decodeV1Message); the claim built again
  // below must then be the same, byte for byte.
  const compiled = decodeV1Message(transaction, badTransaction);
  if (compiled.staticAccounts[0] !== benchPayer)
    throw badTransaction("The fee payer must be Bench's payer");
  if (claimsForAnotherWallet(compiled, wallet, programAddress))
    throw new ClaimFeesError(
      "not_own_wallet",
      "You can only claim your own token's fees"
    );

  const prepared = await buildClaimFeesTransactionFor(
    {
      benchPayer,
      owner: wallet,
      ...venueOfToken(token),
      lifetime: {
        blockhash: compiled.lifetimeToken as string as Blockhash,
        // Not part of the message: it only tells a client when to give up.
        lastValidBlockHeight: 0n,
      },
    },
    programAddress
  );
  if (!sameBytes(prepared.messageBytes, transaction.messageBytes))
    throw badTransaction("The transaction isn't the claim Bench prepared");
}

/** The member's own signature, made in their browser; bench_payer's slot still empty. */
async function checkMemberSignature(
  transaction: Transaction,
  wallet: Address,
  benchPayer: Address
): Promise<void> {
  for (const [slot, value] of Object.entries(transaction.signatures)) {
    if (slot !== wallet && slot !== benchPayer)
      throw badTransaction("The transaction has unexpected signers");
    if (slot === benchPayer && value !== null)
      throw badTransaction("Bench's payer's signature slot must be empty");
  }
  const sent = transaction.signatures[wallet];
  let valid = false;
  try {
    valid =
      !!sent &&
      (await verifySignature(
        await getPublicKeyFromAddress(wallet),
        sent as SignatureBytes,
        transaction.messageBytes
      ));
  } catch {
    valid = false;
  }
  if (!valid) throw badTransaction("Your signature is missing or invalid");
}

/**
 * Relays the member's signed claim. It checks everything again, trusting
 * nothing from prepare:
 * - the member's own live token and its pool, read from the chain;
 * - the message, byte for byte the claim Bench builds for the member's own
 *   wallet and that token (only its blockhash is its own);
 * - the member's signature valid, bench_payer's slot empty, no other signer;
 * - the payout and bench_payer's balance, as prepare checks them.
 * Then it simulates the claim as the member sent it, adds bench_payer's
 * signature, sends and confirms.
 *
 * One claim per member goes through here at a time (`deps.inFlight`): a
 * second one meanwhile is refused as "claim_pending" before anything is
 * read.
 *
 * Throws `ClaimFeesError`. bench_payer signs only a claim that passed the
 * simulation, so whatever is refused before that left nothing signed or
 * sent. Two refusals come after bench_payer signed: "claim_failed", the
 * claim landed and the program refused it, so nothing was paid; and
 * "not_confirmed", it wasn't seen to land in time. That one may still land
 * until its blockhash runs out: the token's page shows whether it did. A
 * send whose answer fails counts as sent: the node may have passed the claim
 * on before the answer was lost.
 */
export async function relayClaimFees(
  member: ClaimFeesMember | null,
  transaction: string,
  deps: ClaimFeesDependencies
): Promise<ClaimFeesResult> {
  const wallet = await ownWallet(member, deps);
  // ownWallet refuses a request without a member.
  const memberId = member!.id;
  if (deps.inFlight && !deps.inFlight.begin(memberId))
    throw new ClaimFeesError(
      "claim_pending",
      "A claim of yours is on its way. Wait until it has landed, then look at what is left to claim"
    );
  try {
    return await relayOwnClaim(memberId, wallet, transaction, deps);
  } finally {
    deps.inFlight?.end(memberId);
  }
}

/** The relay itself, for the member's own `wallet` (relayClaimFees). */
async function relayOwnClaim(
  memberId: string,
  wallet: Address,
  transaction: string,
  deps: ClaimFeesDependencies
): Promise<ClaimFeesResult> {
  const nowMs = deps.nowMs ?? Date.now;
  const started = nowMs();
  const decoded = decodeWireTransaction(transaction, badTransaction);
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const benchPayer = deps.benchPayer.address;

  const token = await readLiveToken(wallet, deps, programAddress);
  await checkClaimFeesTransaction(decoded, {
    wallet,
    benchPayer,
    token,
    programAddress,
  });
  await checkMemberSignature(decoded, wallet, benchPayer);
  await readPayout(wallet, token, deps, programAddress);

  // Simulated as the member sent it: bench_payer signs only what passed, and
  // no RPC holds a fully signed claim that Bench decided not to send.
  await simulateClaim(getBase64EncodedWireTransaction(decoded), deps);

  // Bench's payer pays a claim's fee only within the day's budget (N-07).
  if (deps.payerBudget) {
    let verdict: string;
    try {
      verdict = await deps.payerBudget.reserve(
        "fee_claim",
        memberId,
        CLAIM_FEES_FEE_LAMPORTS
      );
    } catch {
      verdict = "unreadable";
    }
    if (verdict !== "ok")
      throw new ClaimFeesError(
        "over_budget",
        "Bench has paid for as many claims as it can today: try again tomorrow. Your fees stay where they are"
      );
  }

  const payerSignature = await deps.benchPayer.sign(
    new Uint8Array(decoded.messageBytes)
  );
  // Checked here, since no RPC verifies it before the send: a claim with a
  // bad signature would never land, and the owner would wait for nothing.
  if (
    !(await verifySignature(
      await getPublicKeyFromAddress(benchPayer),
      payerSignature,
      decoded.messageBytes
    ))
  )
    throw new ClaimFeesError("send_failed", "Bench's payer couldn't sign");
  const signed: Transaction = {
    ...decoded,
    signatures: { ...decoded.signatures, [benchPayer]: payerSignature },
  };
  const signature = getSignatureFromTransaction(signed);

  try {
    await deps.rpc.send(getBase64EncodedWireTransaction(signed));
  } catch {
    // The claim is signed, and the node may have passed it on before its
    // answer was lost. So it is waited for like any other: answering that it
    // failed would invite a second claim while this one can still land.
  }
  let confirmation;
  try {
    // What is left of the relay's time (H-33).
    confirmation = await deps.rpc.confirm(signature, {
      timeoutMs: confirmTimeLeft(started, CLAIM_RELAY_BUDGET_MS, nowMs()),
    });
  } catch {
    throw new ClaimFeesError(
      "not_confirmed",
      "The claim was sent and wasn't seen to land. Look at what is left to claim before you claim again"
    );
  }
  if (confirmation.err)
    throw new ClaimFeesError(
      "claim_failed",
      "The claim was refused on-chain and nothing was paid; try again"
    );
  return { status: "claimed", signature };
}
