import "server-only";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  isAddress,
  isSignerRole,
  isWritableRole,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token";
import {
  BENCH_ERROR__WALLET_NOT_PLAIN,
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  getPresaleDepositInstruction,
  getPresaleDepositInstructionDataDecoder,
  getPresaleWithdrawInstruction,
  getPresaleWithdrawInstructionDataDecoder,
  getTokenStateSize,
  PRESALE_DEPOSIT_DISCRIMINATOR,
  PRESALE_WITHDRAW_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import {
  approvalExpiry,
  approvalInstruction,
  ED25519_PROGRAM_ADDRESS,
  isApprovableSeal,
  isApprovalSignatureValid,
  MAX_APPROVAL_LIFETIME_SECONDS,
  readApprovalInstruction,
  readApprovalMessage,
  signApproval,
} from "./approval-signer";
import { isPlainWallet } from "../chain/plain-wallet";
import { decodeTokenAccount } from "../chain/token-account";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  DEPOSIT_COMPUTE_UNIT_LIMIT,
  TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  WITHDRAW_COMPUTE_UNIT_LIMIT,
} from "../trusted-sale/budget";
import { readChainTime } from "../pull/chain";
import { saleRoundOf, sealOf, toHex } from "../trusted-sale/seal";
import { findTicketAddress } from "../trusted-sale/ticket";
import type { MessageSigner } from "./bench-payer";
import { decodeV1Message, decodeWireTransaction } from "../chain/v1-message";
import {
  INSTRUCTIONS_SYSVAR_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
  type RelayRpc,
} from "./pull-key-relay";
import { readTokenState } from "./launch-chain";
import type { PayerBudget } from "./payer-budget";
import { PAYER_COSTS } from "./payer-kinds";
import { confirmTimeLeft, type RelayBlockhashRpc } from "./relay-rpc";
import { typedLevelOf } from "./trust-level-crypto";
import type { TrustLevelStore, TypedLevel } from "./trust-levels";
import {
  checkDepositAccess,
  DEPOSIT_REFUSAL_STATUS,
  findBenchToken,
  MIN_DEPOSIT_LAMPORTS,
  readTicket,
  SALE_PHASE_OPEN,
  type DepositAccessDependencies,
  type DepositRefusalCode,
  type DepositRequester,
} from "./trusted-sale-access";

/**
 * A member's trusted-sale transactions (docs/creator-withdrawal-model.md,
 * Connections and Presale and launch; docs/connections-and-approvals.md §5):
 *
 * - `prepareTrustedSaleTransaction` builds the unsigned version 1 transaction
 *   on the server. A deposit runs the approval checks (trusted-sale-access.ts),
 *   makes the order's seal from the trust level and the secret the member's
 *   browser sent (app/lib/trusted-sale/seal.ts), stores the level and the
 *   secret under it (trust-levels.ts), and only then signs a fresh approval
 *   (version 2: it names the seal), always later than the ticket's last one,
 *   so depositing, withdrawing and depositing again never waits. A store that
 *   fails signs nothing: Bench signs only seals it can reveal at the close.
 *   A deposit of 0 SOL seals an order that holds SOL anew, with a new level.
 *   bench_payer is the fee payer; the member's wallet is the other signer.
 * - A deposit opens the member's own token account of the token first
 *   (the second review's H-11, decided 2026-11-27): the associated token
 *   program's idempotent creation, paid by the member's wallet, in the same
 *   transaction. Bench's payer never pays a depositor's token account, so a
 *   ring of members can't drain it through rent; the payout pays the tokens
 *   into that account and creates none. Where the account is there already
 *   the creation is left out (the verification round's R-H-04-V1): one a
 *   copied session handed to another wallet would make the creation fail,
 *   and with it every later deposit in this sale. Such a deposit goes; its
 *   payout keeps the tokens waiting, and the member receives them in a new
 *   account of theirs (app/lib/trade/revoke.ts: receiveTokens).
 * - **A deposit is paid within Bench's payer budget** (payer-budget.ts; the
 *   verification round's N-07): its fee, and a new ticket's rent, are asked
 *   of the day's total for deposits and the member's own amount once the
 *   simulation has passed, before Bench's payer signs (`over_budget`).
 *   Take-backs are never asked.
 * - The member signs it in their browser with their Turnkey wallet.
 * - `relayTrustedSaleTransaction` trusts nothing from prepare: it checks the
 *   exact shape, the accounts, the approval, the amount and the member's
 *   signature again (and, for a deposit, the approval checks, and that the
 *   approval's seal is one Bench holds for this member's own order in this
 *   sale), simulates it as the member signed it, and only then adds
 *   bench_payer's signature, sends and confirms. One deposit or take-back
 *   per member goes through at a time, and each approval is handed to the
 *   network once.
 *
 * A withdrawal needs no approval, and on-chain not even bench_payer's
 * signature (Bench can't block it); Bench's relay still pays its fee. The
 * program pays it only into a plain wallet (app/lib/chain/plain-wallet.ts;
 * the audit's finding S003, 2026-11-26): prepare refuses a take-back for a
 * wallet that isn't one any more, and the relay says the program's refusal
 * of one in the same words (`wallet_not_plain`). The deposit stays in the
 * sale.
 * Nothing here logs, and refusals name no wallet, member or token.
 */

/**
 * The least time a deposit's approval must have left when the relay takes
 * it, by the later of this server's clock and the chain's (the verification
 * round's N-21): the program refuses an approval past its expiry by the
 * clock of the block that takes the deposit, a few seconds after the
 * relay's simulation, so one relayed in its last seconds would land and
 * fail at Bench's fee. As the pull-key relay's margin (PASSKEY_EXPIRY_MARGIN).
 */
export const DEPOSIT_EXPIRY_MARGIN = 30n;

/** The budgets of deposits and take-backs (../trusted-sale/budget.ts). */
export {
  DEPOSIT_COMPUTE_UNIT_LIMIT,
  TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  WITHDRAW_COMPUTE_UNIT_LIMIT,
};

/** The associated token program's CreateIdempotent: its one byte of data. */
const CREATE_IDEMPOTENT = 1;

export type TrustedSaleAction = "deposit" | "withdraw";

export type PrepareRequest =
  | {
      action: "deposit";
      mint: string;
      /** At least 0.001 SOL, or 0 for a new level of an order that holds SOL. */
      lamports: bigint;
      /** The order's trust level in lamports: `NO_LIMIT` for none, else at least 0.001 SOL. */
      level: bigint;
      /** The secret the member's browser made the seal with (32 bytes). */
      secret: ReadonlyUint8Array;
      /** What the member typed in the level field, kept for their own view; null if nothing. */
      typed?: TypedLevel | null;
    }
  | { action: "withdraw"; mint: string };

/** A deposit's approval as the relay remembers it: whose, for which token, until when (unix seconds). */
export type UsedApproval = {
  wallet: Address;
  mint: Address;
  expiresAt: bigint;
};

export type TrustedSaleDependencies = DepositAccessDependencies & {
  /** Fee payer of every trusted-sale transaction; signs in the relay only, after the simulation. */
  benchPayer: MessageSigner;
  /**
   * The approval key (approval-signer.ts: approvalSigner), loaded only where
   * a deposit needs it: a take-back never waits on it (the second review's
   * H-26). Where it can't be loaded, deposits answer `approval_unavailable`.
   */
  approvalKey(): Promise<MessageSigner>;
  /**
   * The orders' levels (trust-levels.ts): prepare keeps the store's check
   * value for bench_payer's chain (`writeCheck`, the second review's H-18)
   * and the order's level before it signs the approval; the relay sends a
   * deposit only if its approval's seal opens there to the member's own
   * order. Without `writeCheck` (tests), no check value is kept.
   */
  trustLevels: Pick<TrustLevelStore, "store" | "own"> &
    Partial<Pick<TrustLevelStore, "writeCheck" | "readCheck">>;
  /**
   * Sets off the pruning of `mint`'s unused levels after a deposit's prepare
   * (trust-level-pruning.ts; the second review's H-20). It returns at once
   * and never throws. Without it (tests), nothing is pruned.
   */
  pruneLevels?(mint: Address): void;
  /** simulate/send/confirm plus the latest blockhash (relay-rpc.ts). */
  rpc: RelayRpc & RelayBlockhashRpc;
  /**
   * One relayed deposit or take-back per member at a time
   * (trusted-sale-runtime.ts): `begin` answers false while an earlier one of
   * theirs hasn't ended, and `end` releases it. A member's own client can
   * sign one approval into many deposits, or one ticket into two take-backs:
   * posted at once, they would all pass the same simulation, and all but one
   * would land refused (`ApprovalAlreadyUsed`, `EmptyTicket`), each at
   * Bench's fee.
   */
  inFlight?: {
    begin(memberId: string): boolean;
    end(memberId: string): void;
  };
  /**
   * The approvals of the deposits the relay has handed to the network
   * (trusted-sale-runtime.ts): `use` records one and answers false where it
   * was recorded before. Each is remembered until it has expired, which is
   * 15 minutes at the most: the relay refuses an expired approval itself.
   * An approval names no amount, and two prepared in the same second carry
   * the same expiry, so one approval can be signed into deposits that only
   * the program would tell apart, after Bench paid for each.
   */
  approvals?: {
    use(approval: UsedApproval, now: bigint): boolean;
  };
  /**
   * The tighter limit of relayed level changes, deposits of 0 SOL
   * (rate-limit.ts: allowTrustedSaleReseal; the second review's H-15),
   * asked once the deposit is read and before anything is simulated or
   * signed. Without it none is asked.
   */
  allowReseal?(memberId: string): boolean;
  /**
   * Bench's payer budget (payer-budget.ts; N-07): a relayed deposit's fee,
   * and a new ticket's rent, are asked of it before Bench's payer signs.
   * Never asked for a take-back. Without it (tests), nothing is asked.
   */
  payerBudget?: Pick<PayerBudget, "reserve">;
  /** Unix seconds; tests inject. */
  now?: () => bigint;
  /** Milliseconds, for the relay's budget (TRUSTED_SALE_RELAY_BUDGET_MS); tests inject. */
  nowMs?: () => number;
};

/**
 * How long a relayed deposit or take-back may take until its confirmation
 * ends: its route allows 90 seconds (app/api/trusted-sale/relay/route.ts),
 * as long as the member's page waits for it (trusted-sale/client.ts:
 * RELAY_TIMEOUT_MS). The reads, the simulation and the send each have a
 * limit of their own (relay-rpc.ts, token-chain.ts: createAccountReader),
 * and the confirmation is given what is left (confirmTimeLeft), so the relay
 * answers within the route's time (the second review's H-33).
 */
export const TRUSTED_SALE_RELAY_BUDGET_MS = 80_000;

/**
 * Why a trusted-sale transaction didn't go through. Once a transaction is
 * signed and checked, where it failed says whether it can still land, so a
 * page can tell a deposit that may yet arrive from one that certainly
 * won't:
 * - `simulation_unavailable`: the RPC didn't answer the simulation. Nothing
 *   was sent;
 * - `simulation_failed`: the simulation refused it. Nothing was sent;
 * - `send_failed`: sending it failed. It may have reached the node, and may
 *   still land;
 * - `not_confirmed`: it was sent, and its confirmation didn't come in
 *   time. It may still land;
 * - `failed_on_chain`: it landed, and the program refused it. Nothing
 *   moved; Bench's payer paid the fee.
 * `send_failed` is also what the routes answer for a failure they didn't
 * expect (trusted-sale-handlers.ts). Two refusals come before anything is
 * signed or sent: `relay_pending`, an earlier deposit or take-back of the
 * member's is still on its way through the relay; and `approval_used`, a
 * deposit with this approval was handed to the network already.
 * (`no_ticket`, a take-back or a level change without a deposit, is one of
 * the approval checks' codes.) And `wallet_not_plain`: a take-back into a
 * wallet that isn't a plain wallet any more, which the program refuses
 * (`WalletNotPlain`), said by prepare before anything is signed, or by the
 * relay from the simulation. Nothing was sent. And
 * `token_account_handed_away`: the member's own token account of the token
 * (the one a deposit opens, H-11) is there and held by another wallet,
 * which classic SPL Token allows: the associated token program refuses to
 * open it again, so the deposit would fail. Said by prepare before anything
 * is stored or signed, and by the relay before the simulation. Nothing was
 * sent.
 */
export type TrustedSaleErrorCode =
  | DepositRefusalCode
  | "bad_transaction"
  | "relay_pending"
  | "approval_used"
  | "simulation_failed"
  | "simulation_unavailable"
  | "send_failed"
  | "not_confirmed"
  | "failed_on_chain"
  | "wallet_not_plain"
  | "token_account_handed_away"
  /**
   * The order's secret was made for an earlier round of a sale that
   * reopened, and a reveal of that round may have made it public (the
   * verification round's N03-X1): the member's browser read an old round.
   */
  | "secret_published"
  /** Bench's approval key couldn't be loaded, or its level store can't be trusted: no deposit now; take-backs go on. */
  | "approval_unavailable"
  /** Bench's payer has paid for as many deposits as its budget allows today, or the member's own share of it (N-07); take-backs go on. */
  | "over_budget"
  | "signed_out"
  | "rate_limited";

/** HTTP statuses for the routes. */
export const TRUSTED_SALE_STATUS: Record<TrustedSaleErrorCode, number> = {
  ...DEPOSIT_REFUSAL_STATUS,
  bad_transaction: 400,
  relay_pending: 409,
  approval_used: 409,
  simulation_failed: 422,
  simulation_unavailable: 503,
  send_failed: 502,
  not_confirmed: 504,
  failed_on_chain: 422,
  wallet_not_plain: 409,
  token_account_handed_away: 409,
  secret_published: 409,
  approval_unavailable: 503,
  over_budget: 503,
};

export class TrustedSaleError extends Error {
  readonly status: number;
  constructor(
    readonly code: TrustedSaleErrorCode,
    message: string,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "TrustedSaleError";
    this.status = TRUSTED_SALE_STATUS[code];
  }
}

const badTransaction = (message: string) =>
  new TrustedSaleError("bad_transaction", message);

/** The approval key, or `approval_unavailable`: what failed to load is the server's own, and nothing of it is said. */
async function approvalKeyOf(
  deps: Pick<TrustedSaleDependencies, "approvalKey">
): Promise<MessageSigner> {
  try {
    return await deps.approvalKey();
  } catch {
    throw new TrustedSaleError(
      "approval_unavailable",
      "Deposits aren't available right now: take-backs still are"
    );
  }
}

const tokenAccountHandedAway = () =>
  new TrustedSaleError(
    "token_account_handed_away",
    "Your account of this token is held by another wallet now, so a deposit can't open it. Only that wallet can hand it back or close it"
  );

/**
 * Refuses a deposit whose token account is there and held by another
 * wallet (`token_account_handed_away`): the associated token program's
 * idempotent creation fails on it (InvalidOwner), and so would the deposit.
 * An account with a delegate or a close authority is the member's still:
 * the deposit goes, and the payout parks its tokens (H-04).
 */
async function refuseHandedAway(
  deps: Pick<TrustedSaleDependencies, "accounts">,
  tokenAccount: Address,
  wallet: Address
): Promise<void> {
  const account = await deps.accounts.getAccount(tokenAccount);
  if (!account || account.owner !== TOKEN_PROGRAM_ADDRESS) return;
  const held = decodeTokenAccount(account.data);
  if (held && held.owner !== wallet) throw tokenAccountHandedAway();
}

const walletNotPlain = () =>
  new TrustedSaleError(
    "wallet_not_plain",
    "Your wallet can't receive SOL from Bench any more: it isn't a plain wallet now, so the program refuses to pay a take-back into it. Your deposit stays in the sale"
  );

/**
 * Whether a take-back's simulation failed with the program's
 * `WalletNotPlain` (6109): by the number in the transaction's error (kit's
 * RPC hands it over as a bigint, a test as a number) and, where the
 * simulation has logs, by its name as Anchor logs it too. A take-back calls
 * only the System Program besides Bench's, whose errors lie far below.
 */
function refusedAsNotPlain(simulation: {
  err: unknown;
  logs: readonly string[] | null;
}): boolean {
  const { err, logs } = simulation;
  if (typeof err !== "object" || err === null) return false;
  const failure = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(failure)) return false;
  const reason: unknown = failure[1];
  const custom =
    typeof reason === "object" && reason !== null
      ? (reason as { Custom?: unknown }).Custom
      : undefined;
  if (
    (typeof custom !== "number" && typeof custom !== "bigint") ||
    Number(custom) !== BENCH_ERROR__WALLET_NOT_PLAIN
  )
    return false;
  return (
    !logs ||
    logs.some((line) =>
      line.includes(
        `Error Code: WalletNotPlain. Error Number: ${BENCH_ERROR__WALLET_NOT_PLAIN}.`
      )
    )
  );
}

const nowSeconds = (deps: { now?: () => bigint }) =>
  deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/**
 * The later of this server's clock (`now`) and the chain's, in Unix
 * seconds: the chain's is the Clock sysvar at "confirmed". A chain clock
 * that can't be read leaves the server's.
 */
async function laterClock(
  deps: Pick<TrustedSaleDependencies, "accounts">,
  now: bigint
): Promise<bigint> {
  try {
    const chain = await readChainTime({
      account: (address) => deps.accounts.getAccount(address),
    });
    return chain > now ? chain : now;
  } catch {
    return now;
  }
}

/**
 * Refuses a new order's secret where it is one a reveal of this sale may
 * have published (the verification round's N03-X1): the sale reopened after
 * a close lapsed, the member's ticket still holds an order sealed before
 * that (its last approval expired before the reopening, so it was sealed in
 * the round the close revealed), and the secret is that order's. An order's
 * secret depends on the sale's round, which the member's browser reads from
 * its own RPC: one that answers an old round makes the browser seal anew
 * with the published secret, and anyone could then find the new level from
 * its seal. Bench holds the old order's level and secret, so the seal of
 * that level with the new secret is the old seal exactly when the secret is
 * the old one. A browser that read the round right never sends it.
 */
async function refusePublishedSecret(
  deps: Pick<TrustedSaleDependencies, "accounts" | "trustLevels">,
  order: {
    mint: Address;
    owner: Address;
    wallet: Address;
    existing: Awaited<ReturnType<typeof readTicket>>;
    secret: ReadonlyUint8Array;
    programAddress: Address;
  }
): Promise<void> {
  const { existing } = order;
  if (!existing || existing.amount === 0n) return;
  const state = await readTokenState(
    deps.accounts,
    order.owner,
    order.programAddress
  );
  if (!state || state.mint !== order.mint) return;
  const round = saleRoundOf(state);
  if (round === 0n || existing.lastApprovalExpiresAt >= round) return;
  const seal = Uint8Array.from(existing.seal);
  const kept = await deps.trustLevels.own({
    mint: order.mint,
    seal,
    wallet: order.wallet,
  });
  if (!kept) return;
  if (
    toHex(await sealOf(order.mint, order.wallet, kept.level, order.secret)) ===
    toHex(seal)
  )
    throw new TrustedSaleError(
      "secret_published",
      "This sale opened again since your last order, and your order was sealed for the earlier round. Reload the page and set your level again"
    );
}

// ---------------------------------------------------------------- tickets

// Where a depositor's ticket lives is worked out in one place, which a
// member's own browser uses too (app/lib/trusted-sale/ticket.ts); reading
// one, in the approval checks' module (a level change needs SOL in it).
export { findTicketAddress, readTicket };

/** A depositor's associated token account of `mint`, classic SPL Token's: where the payout pays their tokens. */
async function depositorTokenAccount(
  wallet: Address,
  mint: Address
): Promise<Address> {
  const [found] = await findAssociatedTokenPda({
    owner: wallet,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return found;
}

// ---------------------------------------------------------------- prepare

/** The unsigned v1 transaction: bench_payer pays, both limits in the config. */
async function compileUnsigned(
  deps: TrustedSaleDependencies,
  instructions: readonly Instruction[],
  computeUnitLimit: number
): Promise<string> {
  const lifetime = await deps.rpc.latestBlockhash();
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(deps.benchPayer.address),
        m
      ),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: lifetime.blockhash as Blockhash,
          lastValidBlockHeight: lifetime.lastValidBlockHeight,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit,
          loadedAccountsDataSizeLimit:
            TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        },
        m
      )
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/**
 * Builds the unsigned v1 transaction for the signed-in member. Deposit:
 * checkDepositAccess (the level included), then the ticket's last expiry →
 * approvalExpiry → the seal → trustLevels.writeCheck and .store →
 * signApproval → [the
 * member's token account of this mint, created if it is missing and paid by
 * their wallet; Ed25519 approval; presale_deposit]. Withdraw: the member's
 * own ticket must hold SOL, and their wallet must still be a plain wallet →
 * [presale_withdraw]. bench_payer is the fee payer; the member's wallet the
 * other required signer. Returns base64 wire bytes with empty signatures.
 */
export async function prepareTrustedSaleTransaction(
  member: DepositRequester | null,
  request: PrepareRequest,
  deps: TrustedSaleDependencies
): Promise<{ transaction: string }> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const [global] = await findGlobalPda({ programAddress });

  if (request.action === "deposit") {
    const { secret } = request;
    if (typeof request.level !== "bigint")
      throw new TrustedSaleError(
        "bad_request",
        "Not a trust level in lamports"
      );
    if (!(secret instanceof Uint8Array) || secret.length !== 32)
      throw new TrustedSaleError(
        "bad_request",
        "An order's secret is 32 bytes"
      );
    const typed =
      request.typed === undefined || request.typed === null
        ? null
        : typedLevelOf(request.typed);
    if (request.typed && !typed)
      throw new TrustedSaleError(
        "bad_request",
        "Not a level as the level field takes one"
      );
    const access = await checkDepositAccess(
      {
        member,
        mint: request.mint,
        lamports: request.lamports,
        level: request.level,
      },
      deps
    );
    if (!access.ok) throw new TrustedSaleError(access.code, access.message);
    const mint = access.token.mint;
    // The member's token account of this mint, which the deposit opens
    // where it isn't there yet. One that is there, even one handed to
    // another wallet, isn't opened again (R-H-04-V1).
    const tokenAccountAddress = await depositorTokenAccount(
      access.wallet,
      mint
    );
    const tokenAccountThere =
      (await deps.accounts.getAccount(tokenAccountAddress)) !== null;
    const ticket = await findTicketAddress(mint, access.wallet, programAddress);
    const existing = await readTicket(deps.accounts, ticket, programAddress);
    await refusePublishedSecret(deps, {
      mint,
      owner: access.token.owner,
      wallet: access.wallet,
      existing,
      secret,
      programAddress,
    });
    let expiresAt: bigint;
    try {
      expiresAt = approvalExpiry(
        nowSeconds(deps),
        existing?.lastApprovalExpiresAt ?? 0n
      );
    } catch {
      throw new TrustedSaleError(
        "bad_request",
        "Your last approval is still too far ahead; try again in a minute"
      );
    }
    // The order's seal for the member's own wallet, and its level and
    // secret stored under it before anything is signed: if the store fails,
    // nothing is. The approval key first: without it nothing is stored.
    const seal = await sealOf(mint, access.wallet, request.level, secret);
    const approvalKey = await approvalKeyOf(deps);
    // The check value first: a store that holds this chain's levels holds it
    // too, which the launcher reads before it reveals (H-18). One that
    // doesn't open with this server's key takes no deposit: every launch
    // would wait on it (the verification round's N-14).
    if (
      (await deps.trustLevels.readCheck?.(deps.benchPayer.address)) ===
      "unreadable"
    )
      throw new TrustedSaleError(
        "approval_unavailable",
        "Bench can't take deposits right now; you can still take a deposit back"
      );
    await deps.trustLevels.writeCheck?.(deps.benchPayer.address);
    await deps.trustLevels.store({
      mint,
      seal,
      level: request.level,
      secret,
      typed,
    });
    const approval = await signApproval(
      {
        programId: programAddress,
        wallet: access.wallet,
        mint,
        expiresAt,
        seal,
      },
      approvalKey
    );
    const [saleVault] = await findSaleVaultPda({ mint }, { programAddress });
    const deposit = getPresaleDepositInstruction(
      {
        depositor: createNoopSigner(access.wallet),
        benchPayer: createNoopSigner(deps.benchPayer.address),
        global,
        tokenState: access.token.address,
        saleVault,
        ticket,
        amount: access.lamports,
      },
      { programAddress }
    );
    // The member's own token account of this mint, paid by their wallet
    // (H-11), where it isn't there yet. First, so the approval stays
    // directly before presale_deposit.
    const tokenAccount = tokenAccountThere
      ? []
      : [
          getCreateAssociatedTokenIdempotentInstruction({
            payer: createNoopSigner(access.wallet),
            ata: tokenAccountAddress,
            owner: access.wallet,
            mint,
          }),
        ];
    const transaction = await compileUnsigned(
      deps,
      [...tokenAccount, approvalInstruction(approval), deposit],
      DEPOSIT_COMPUTE_UNIT_LIMIT
    );
    // The sale's levels no ticket holds, from earlier prepares (H-20).
    deps.pruneLevels?.(mint);
    return { transaction };
  }

  // A withdrawal: the member's own ticket in an open sale, holding SOL.
  if (!member) throw new TrustedSaleError("signed_out", "Sign in first");
  if (deps.allow && !deps.allow(member.id))
    throw new TrustedSaleError(
      "rate_limited",
      "Too many requests; try again in a few minutes"
    );
  if (!isAddress(request.mint))
    throw new TrustedSaleError("bad_request", "Not a token address");
  const wallet = await deps.memberWallet(member.id);
  if (!wallet)
    throw new TrustedSaleError("no_wallet", "Your wallet can't be read");
  const token = await findBenchToken(
    deps.accounts,
    request.mint,
    programAddress,
    nowSeconds(deps)
  );
  if (!token)
    throw new TrustedSaleError("not_a_bench_token", "Not a Bench token");
  if (token.phase !== SALE_PHASE_OPEN)
    throw new TrustedSaleError("sale_not_open", "This Trusted Sale isn't open");
  const ticket = await findTicketAddress(token.mint, wallet, programAddress);
  const existing = await readTicket(deps.accounts, ticket, programAddress);
  if (!existing || existing.amount === 0n)
    throw new TrustedSaleError(
      "no_ticket",
      "You have no deposit in this Trusted Sale"
    );
  // The program pays the deposit back only into a plain wallet, by its
  // program and data: one that isn't any more gets nothing to sign.
  if (!isPlainWallet(await deps.accounts.getAccount(wallet)))
    throw walletNotPlain();
  const [saleVault] = await findSaleVaultPda(
    { mint: token.mint },
    { programAddress }
  );
  const withdraw = getPresaleWithdrawInstruction(
    {
      depositor: createNoopSigner(wallet),
      // Not a signer on-chain: Bench pays the fee as fee payer, by policy.
      benchPayer: deps.benchPayer.address,
      global,
      tokenState: token.address,
      saleVault,
      ticket,
    },
    { programAddress }
  );
  return {
    transaction: await compileUnsigned(
      deps,
      [withdraw],
      WITHDRAW_COMPUTE_UNIT_LIMIT
    ),
  };
}

// ---------------------------------------------------------------- the relay

/** Refuses a budget that's missing, over `computeUnitCap`, or asks for more heap. */
function checkBudget(
  config: V1TransactionConfig | undefined,
  computeUnitCap: number
) {
  const {
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    priorityFeeLamports,
    heapSize,
  } = config ?? {};
  if (!computeUnitLimit || computeUnitLimit > computeUnitCap)
    throw badTransaction(
      `The transaction must set a compute unit limit of at most ${computeUnitCap}`
    );
  if (
    !loadedAccountsDataSizeLimit ||
    loadedAccountsDataSizeLimit > TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT
  )
    throw badTransaction(
      `The transaction must set a loaded accounts data size limit of at most ${TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT} bytes`
    );
  // Bench pays the fee, and its pages set no priority fee on a deposit or a
  // take-back: a member's own client can't make Bench pay one (decided
  // 2026-11-13, step 10; the close alone carries a fee, Bench's own, since
  // 2026-11-30).
  if (priorityFeeLamports !== undefined)
    throw badTransaction(
      "Bench pays this transaction's fee, so it carries no priority fee"
    );
  if (heapSize !== undefined)
    throw badTransaction(
      "A Trusted Sale transaction doesn't need a larger heap"
    );
}

/** The instruction's accounts must be exactly `want`; the depositor's slot is the member's wallet. */
function checkAccounts(
  instruction: Instruction,
  want: readonly Address[],
  action: TrustedSaleAction
) {
  const got = (instruction.accounts ?? []).map((meta) => meta.address);
  if (got.length !== want.length)
    throw badTransaction(`The ${action} instruction has unexpected accounts`);
  if (got[0] !== want[0])
    throw new TrustedSaleError(
      "not_own_wallet",
      "Deposits and withdrawals come only from your own wallet"
    );
  want.forEach((account, position) => {
    if (got[position] !== account)
      throw badTransaction(`The ${action} instruction has unexpected accounts`);
  });
}

/** The token state named at `address`: our program's, at its owner's PDA, for its mint. */
async function tokenAt(
  deps: TrustedSaleDependencies,
  address: Address,
  programAddress: Address
) {
  const account = await deps.accounts.getAccount(address);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenStateSize() ||
    !startsWith(account.data, TOKEN_STATE_DISCRIMINATOR)
  )
    throw new TrustedSaleError("not_a_bench_token", "Not a Bench token");
  const mint = getAddressDecoder().decode(
    Uint8Array.from(account.data).subarray(40, 72)
  );
  const token = await findBenchToken(
    deps.accounts,
    mint,
    programAddress,
    nowSeconds(deps)
  );
  if (!token || token.address !== address)
    throw new TrustedSaleError("not_a_bench_token", "Not a Bench token");
  return token;
}

/**
 * Checks that `transaction` is exactly one of the member's trusted-sale
 * transactions (see above) and returns which, with a deposit's approval.
 */
async function checkTrustedSaleTransaction(
  transaction: Transaction,
  context: {
    member: DepositRequester;
    wallet: Address;
    deps: TrustedSaleDependencies;
    programAddress: Address;
  }
): Promise<{
  action: TrustedSaleAction;
  approval: UsedApproval | null;
  /** A deposit's ticket: whether it is new decides what Bench's payer pays. */
  ticket: Address | null;
}> {
  const { member, wallet, deps, programAddress } = context;
  // A version 1 message a cluster reads as kit does, or nothing
  // (../chain/v1-message.ts: decodeV1Message).
  const compiled = decodeV1Message(transaction, badTransaction);
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    throw badTransaction("The transaction message can't be read");
  }

  const accounts = compiled.staticAccounts;
  const {
    numSignerAccounts,
    numReadonlySignerAccounts,
    numReadonlyNonSignerAccounts,
  } = compiled.header;
  const benchPayer = deps.benchPayer.address;
  if (accounts[0] !== benchPayer)
    throw badTransaction("The fee payer must be Bench's payer");

  const instructions = message.instructions;
  const last = instructions[instructions.length - 1];
  if (!last || last.programAddress !== programAddress)
    throw badTransaction("The transaction must end with a Bench instruction");
  const data = last.data ?? new Uint8Array();
  const action: TrustedSaleAction | null = startsWith(
    data,
    PRESALE_DEPOSIT_DISCRIMINATOR
  )
    ? "deposit"
    : startsWith(data, PRESALE_WITHDRAW_DISCRIMINATOR)
      ? "withdraw"
      : null;
  if (!action)
    throw badTransaction(
      "The Bench instruction isn't a Trusted Sale deposit or withdrawal"
    );

  const [global] = await findGlobalPda({ programAddress });
  let want: Address[];
  let mint: Address;
  let approval: UsedApproval | null = null;
  /** A deposit's: the member's own associated token account of the mint, where it creates it. */
  let tokenAccount: Address | null = null;
  let ticket: Address | null = null;
  if (action === "deposit") {
    // The creation of the member's token account first, where it isn't
    // there yet; left out where it is (R-H-04-V1).
    if (instructions.length !== 3 && instructions.length !== 2)
      throw badTransaction(
        "A deposit is exactly the approval check and presale_deposit, after the creation of your token account where it isn't there yet"
      );
    checkBudget(message.config, DEPOSIT_COMPUTE_UNIT_LIMIT);
    const creation = instructions.length === 3 ? instructions[0] : null;
    const check = instructions[instructions.length - 2];
    if (
      check.programAddress !== ED25519_PROGRAM_ADDRESS ||
      check.accounts?.length
    )
      throw badTransaction(
        "The instruction before presale_deposit must be the Ed25519 approval check"
      );
    const signedApproval = readApprovalInstruction(
      check.data ?? new Uint8Array()
    );
    if (!signedApproval)
      throw badTransaction("The approval check isn't a single approval");
    if (signedApproval.signer !== (await approvalKeyOf(deps)).address)
      throw badTransaction(
        "The approval isn't signed with Bench's approval key"
      );
    const terms = readApprovalMessage(signedApproval.message);
    if (!terms) throw badTransaction("The approval message can't be read");
    if (terms.programId !== programAddress)
      throw badTransaction("The approval is for another program");
    if (terms.wallet !== wallet)
      throw new TrustedSaleError(
        "not_own_wallet",
        "Deposits come only from your own wallet"
      );
    if (!isApprovableSeal(terms.seal))
      throw badTransaction("The approval names no order's seal");
    const now = nowSeconds(deps);
    if (terms.expiresAt > now + MAX_APPROVAL_LIFETIME_SECONDS)
      throw badTransaction("The approval is valid for too long");
    // At least DEPOSIT_EXPIRY_MARGIN left, by the later of the two clocks
    // (N-21): the program checks the chain's.
    if (terms.expiresAt < (await laterClock(deps, now)) + DEPOSIT_EXPIRY_MARGIN)
      throw badTransaction(
        "The approval has expired; prepare the deposit again"
      );
    if (!(await isApprovalSignatureValid(signedApproval)))
      throw badTransaction("The approval's signature is invalid");

    let amount: bigint;
    try {
      const [decoded, end] = getPresaleDepositInstructionDataDecoder().read(
        data,
        0
      );
      if (end !== data.length) throw new Error("trailing bytes");
      amount = decoded.amount;
    } catch {
      throw badTransaction("The deposit's data can't be read");
    }
    if (amount !== 0n && amount < MIN_DEPOSIT_LAMPORTS)
      throw new TrustedSaleError(
        "below_minimum",
        "The minimum deposit is 0.001 SOL"
      );
    // A level change gains nobody SOL and costs Bench a deposit's fee: it
    // has a tighter limit of its own (H-15).
    if (amount === 0n && deps.allowReseal && !deps.allowReseal(member.id))
      throw new TrustedSaleError(
        "rate_limited",
        "Too many level changes; try again in a few minutes"
      );
    // Every approval check again: the token, its owner, the connection, and
    // for a deposit of 0, SOL in the member's ticket.
    const access = await checkDepositAccess(
      { member, mint: terms.mint, lamports: amount, wallet },
      { ...deps, allow: undefined }
    );
    if (!access.ok) throw new TrustedSaleError(access.code, access.message);
    mint = access.token.mint;
    // The seal must be one Bench holds, opening to the member's own order in
    // this sale: so Bench can reveal every order it lets in.
    if (!(await deps.trustLevels.own({ mint, seal: terms.seal, wallet })))
      throw badTransaction(
        "The approval names an order Bench doesn't hold; prepare the deposit again"
      );
    approval = { wallet, mint, expiresAt: terms.expiresAt };
    if (creation) {
      // First, the member's own token account of this mint, paid by their
      // wallet (H-11): exactly the idempotent creation, nothing else.
      tokenAccount = await depositorTokenAccount(wallet, mint);
      checkTokenAccountCreation(creation, { wallet, mint, tokenAccount });
      // Handed to another wallet since it was prepared: the creation would fail.
      await refuseHandedAway(deps, tokenAccount, wallet);
    }
    const [saleVault] = await findSaleVaultPda({ mint }, { programAddress });
    ticket = await findTicketAddress(mint, wallet, programAddress);
    want = [
      wallet,
      benchPayer,
      global,
      access.token.address,
      saleVault,
      ticket,
      INSTRUCTIONS_SYSVAR_ADDRESS,
      SYSTEM_PROGRAM_ADDRESS,
    ];
  } else {
    if (instructions.length !== 1)
      throw badTransaction("A withdrawal is exactly presale_withdraw");
    checkBudget(message.config, WITHDRAW_COMPUTE_UNIT_LIMIT);
    try {
      const [, end] = getPresaleWithdrawInstructionDataDecoder().read(data, 0);
      if (end !== data.length) throw new Error("trailing bytes");
    } catch {
      throw badTransaction("The withdrawal's data can't be read");
    }
    const named = (last.accounts ?? []).map((meta) => meta.address);
    if (named.length !== 7)
      throw badTransaction("The withdraw instruction has unexpected accounts");
    if (named[0] !== wallet)
      throw new TrustedSaleError(
        "not_own_wallet",
        "Withdrawals go only to your own wallet"
      );
    const token = await tokenAt(deps, named[3], programAddress);
    if (token.phase !== SALE_PHASE_OPEN)
      throw new TrustedSaleError(
        "sale_not_open",
        "This Trusted Sale isn't open"
      );
    mint = token.mint;
    const [saleVault] = await findSaleVaultPda({ mint }, { programAddress });
    want = [
      wallet,
      benchPayer,
      global,
      token.address,
      saleVault,
      await findTicketAddress(mint, wallet, programAddress),
      SYSTEM_PROGRAM_ADDRESS,
    ];
  }
  checkAccounts(last, want, action);

  // Nothing else named, signing or writable. A deposit names the two
  // programs of its token account's creation, the mint and that account too.
  const allowed = new Set<Address>([
    ...want,
    programAddress,
    ...(action === "deposit" ? [ED25519_PROGRAM_ADDRESS] : []),
    ...(action === "deposit" && tokenAccount
      ? [
          ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
          TOKEN_PROGRAM_ADDRESS,
          mint,
          tokenAccount,
        ]
      : []),
  ]);
  if (accounts.some((account) => !allowed.has(account)))
    throw badTransaction(
      "The transaction names accounts a Trusted Sale transaction doesn't use"
    );
  const signers = accounts.slice(0, numSignerAccounts);
  if (
    signers.length !== 2 ||
    !signers.includes(benchPayer) ||
    !signers.includes(wallet)
  )
    throw badTransaction("The transaction has unexpected signers");
  const writableAllowed = new Set<Address>([
    wallet,
    benchPayer,
    want[3],
    want[4],
    want[5],
    ...(tokenAccount ? [tokenAccount] : []),
  ]);
  const writable = accounts.filter((_, index) =>
    index < numSignerAccounts
      ? index < numSignerAccounts - numReadonlySignerAccounts
      : index < accounts.length - numReadonlyNonSignerAccounts
  );
  if (writable.some((account) => !writableAllowed.has(account)))
    throw badTransaction(
      "Only the wallet, Bench's payer, the sale's accounts and your token account may be writable"
    );
  return { action, approval, ticket };
}

/**
 * Asks Bench's payer budget for a deposit's fee, and its ticket's rent
 * where the ticket is new (N-07): `over_budget` where the day's total or
 * the member's own amount leaves no room, or the budget can't be read.
 */
async function payForDeposit(
  deps: Pick<TrustedSaleDependencies, "accounts">,
  budget: Pick<PayerBudget, "reserve">,
  member: DepositRequester,
  ticket: Address,
  programAddress: Address
): Promise<void> {
  const held = await readTicket(deps.accounts, ticket, programAddress);
  const lamports =
    PAYER_COSTS.depositFee + (held ? 0n : PAYER_COSTS.ticketRent);
  let verdict: string;
  try {
    verdict = await budget.reserve("deposit", member.id, lamports);
  } catch {
    verdict = "unreadable";
  }
  if (verdict !== "ok")
    throw new TrustedSaleError(
      "over_budget",
      "Bench has paid for as many deposits as it can today: try again tomorrow. You can still take a deposit back"
    );
}

/**
 * A deposit's first instruction: exactly the associated token program's
 * idempotent creation (data `[1]`) of `tokenAccount`, the member's own
 * associated token account of `mint`, paid by their wallet, which signs and
 * pays (writable), the account writable: [payer = wallet, the account, owner
 * = wallet, mint, System Program, SPL Token]. Anything else is refused: a
 * creation paid by Bench's payer would be the rent H-11 is about, and one
 * for another wallet or token would spend the member's SOL on an account
 * they didn't ask for.
 */
function checkTokenAccountCreation(
  instruction: Instruction,
  expected: { wallet: Address; mint: Address; tokenAccount: Address }
) {
  const data = instruction.data ?? new Uint8Array();
  if (
    instruction.programAddress !== ASSOCIATED_TOKEN_PROGRAM_ADDRESS ||
    data.length !== 1 ||
    data[0] !== CREATE_IDEMPOTENT
  )
    throw badTransaction(
      "A deposit begins with the idempotent creation of your token account"
    );
  const named = instruction.accounts ?? [];
  const { wallet, mint, tokenAccount } = expected;
  const want = [
    wallet,
    tokenAccount,
    wallet,
    mint,
    SYSTEM_PROGRAM_ADDRESS,
    TOKEN_PROGRAM_ADDRESS,
  ];
  if (
    named.length !== want.length ||
    named.some((meta, position) => meta.address !== want[position])
  )
    throw badTransaction(
      "The token account's creation must be your own token account of this token, paid by your wallet"
    );
  if (
    !isSignerRole(named[0].role) ||
    !isWritableRole(named[0].role) ||
    !isWritableRole(named[1].role)
  )
    throw badTransaction(
      "The token account's creation must be paid by your wallet and write the account"
    );
}

/**
 * Re-checks everything, trusting nothing from prepare:
 * - v1, a message a cluster can read as kit does (malformedV1Message), fee
 *   payer bench_payer, budget within caps;
 * - exactly [the member's token account's idempotent creation, paid by
 *   their wallet; Ed25519; presale_deposit] or [presale_withdraw];
 * - every account as expected for the member's own wallet and this mint;
 * - the approval our key's, for this program, wallet and mint, now ≤ expiry ≤ now + 900,
 *   naming a seal the program takes;
 * - amount ≥ minimum (or 0, with SOL in the member's ticket), and
 *   checkDepositAccess again for a deposit;
 * - the approval's seal one Bench holds, opening to the member's own order
 *   in this sale (trust-levels.ts);
 * - the member's signature valid.
 * Then it simulates the transaction as the member signed it, takes a
 * deposit's approval as used, adds bench_payer's signature, sends and
 * confirms.
 *
 * One deposit or take-back per member goes through here at a time
 * (`deps.inFlight`): a second one meanwhile is refused as "relay_pending"
 * before anything is read. A deposit whose approval the relay handed to the
 * network before is refused as "approval_used" (`deps.approvals`).
 */
export async function relayTrustedSaleTransaction(
  member: DepositRequester | null,
  transaction: string,
  deps: TrustedSaleDependencies
): Promise<{ action: TrustedSaleAction; signature: Signature }> {
  if (!member) throw new TrustedSaleError("signed_out", "Sign in first");
  if (deps.allow && !deps.allow(member.id))
    throw new TrustedSaleError(
      "rate_limited",
      "Too many requests; try again in a few minutes"
    );
  const wallet = await deps.memberWallet(member.id);
  if (!wallet)
    throw new TrustedSaleError("no_wallet", "Your wallet can't be read");
  if (deps.inFlight && !deps.inFlight.begin(member.id))
    throw new TrustedSaleError(
      "relay_pending",
      "A deposit or take-back of yours is on its way. Wait until it has landed, then look at your position"
    );
  try {
    return await relayOwnTransaction(member, wallet, transaction, deps);
  } finally {
    deps.inFlight?.end(member.id);
  }
}

/** The relay itself, for the member's own `wallet` (relayTrustedSaleTransaction). */
async function relayOwnTransaction(
  member: DepositRequester,
  wallet: Address,
  transaction: string,
  deps: TrustedSaleDependencies
): Promise<{ action: TrustedSaleAction; signature: Signature }> {
  const nowMs = deps.nowMs ?? Date.now;
  const started = nowMs();
  const decoded = decodeWireTransaction(transaction, badTransaction);
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const { action, approval, ticket } = await checkTrustedSaleTransaction(
    decoded,
    {
      member,
      wallet,
      deps,
      programAddress,
    }
  );

  // The member's own signature, made in their browser; no other slot filled.
  const benchPayer = deps.benchPayer.address;
  for (const [slot, value] of Object.entries(decoded.signatures)) {
    if (slot !== wallet && slot !== benchPayer)
      throw badTransaction("The transaction has unexpected signers");
    if (slot === benchPayer && value !== null)
      throw badTransaction("Bench's payer's signature slot must be empty");
  }
  const sent = decoded.signatures[wallet];
  let valid = false;
  try {
    valid =
      !!sent &&
      (await verifySignature(
        await getPublicKeyFromAddress(wallet),
        sent as SignatureBytes,
        decoded.messageBytes
      ));
  } catch {
    valid = false;
  }
  if (!valid) throw badTransaction("Your signature is missing or invalid");

  // Simulated as the member signed it: bench_payer signs only what passed,
  // and no RPC holds a fully signed transaction that Bench decided not to
  // send.
  let simulation;
  try {
    simulation = await deps.rpc.simulate(
      getBase64EncodedWireTransaction(decoded)
    );
  } catch {
    throw new TrustedSaleError(
      "simulation_unavailable",
      "The RPC didn't answer the simulation; nothing was sent"
    );
  }
  if (simulation.err) {
    // A take-back into a wallet that isn't plain any more, which changed
    // since prepare read it, or which prepare never saw: the program's own
    // refusal, in prepare's words.
    if (action === "withdraw" && refusedAsNotPlain(simulation))
      throw walletNotPlain();
    throw new TrustedSaleError(
      "simulation_failed",
      `The ${action} failed in simulation`,
      simulation.logs ?? undefined
    );
  }

  // Bench's payer pays a deposit's fee, and a new ticket's rent, only
  // within the day's budget (N-07). Never asked for a take-back.
  if (action === "deposit" && ticket && deps.payerBudget)
    await payForDeposit(deps, deps.payerBudget, member, ticket, programAddress);

  // From here on Bench hands the deposit to the network, so its approval
  // counts as used. One refused before this point leaves it unused: the
  // member's page may try the same deposit again.
  if (
    approval &&
    deps.approvals &&
    !deps.approvals.use(approval, nowSeconds(deps))
  )
    throw new TrustedSaleError(
      "approval_used",
      "This deposit's approval was used already; prepare the deposit again"
    );

  const payerSignature = await deps.benchPayer.sign(
    new Uint8Array(decoded.messageBytes)
  );
  // Checked here, since no RPC verifies it before the send: a transaction
  // with a bad signature would never land, and the member would wait for
  // nothing.
  if (
    !(await verifySignature(
      await getPublicKeyFromAddress(benchPayer),
      payerSignature,
      decoded.messageBytes
    ))
  )
    throw new TrustedSaleError("send_failed", "Bench's payer couldn't sign");
  const signed: Transaction = {
    ...decoded,
    signatures: { ...decoded.signatures, [benchPayer]: payerSignature },
  };
  const wire = getBase64EncodedWireTransaction(signed);
  const signature = getSignatureFromTransaction(signed);
  try {
    await deps.rpc.send(wire);
  } catch {
    throw new TrustedSaleError(
      "send_failed",
      "Sending the transaction failed; it may have reached the network"
    );
  }
  let confirmation;
  try {
    // What is left of the relay's time (H-33).
    confirmation = await deps.rpc.confirm(signature, {
      timeoutMs: confirmTimeLeft(
        started,
        TRUSTED_SALE_RELAY_BUDGET_MS,
        nowMs()
      ),
    });
  } catch {
    throw new TrustedSaleError(
      "not_confirmed",
      "The transaction was sent, and wasn't confirmed in time; it may still land"
    );
  }
  if (confirmation.err)
    throw new TrustedSaleError(
      "failed_on_chain",
      `The ${action} landed, and the program refused it; nothing moved`
    );
  return { action, signature };
}
