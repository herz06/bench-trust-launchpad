import "server-only";
import {
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  isWritableRole,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  findTokenStatePda,
  getDlmmWithdrawAllInstructionDataDecoder,
  SalePhase,
  type PasskeyApprovalArgs,
} from "../../generated/bench";
import { pullPlanFor } from "../amm/pull";
import { RetiredTokenError } from "../amm/venue";
import {
  findDlmmOrderAddresses,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { loggedActionDisabled } from "../dlmm/circuit-breaker";
import { DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT } from "../dlmm/pull";
import { decodeV1Message, decodeWireTransaction } from "../chain/v1-message";
import { findPullAccounts } from "../pull/accounts";
import { getTipInstruction, parseTipInstruction } from "../pull/jito";
import type { MessageSigner } from "./bench-payer";
import { readTokenState } from "./launch-chain";
import { readTokenVenue } from "./token-venue";
import { SECP256R1_PROGRAM_ADDRESS } from "./pull-key-relay";
import type { PullSubmitter } from "./pull-submitter";
import type { AccountReader } from "./token-chain";

/**
 * The owner's pull, relayed (docs/creator-withdrawal-model.md, Pull without
 * warning 3 to 5). The owner's browser builds the pull, approves it with the
 * passkey and signs it with the wallet (app/lib/pull). This is the one step
 * in which Bench sees it:
 *
 * 1. It must be exactly the member's own pull: a version 1 message paid by
 *    the token's owner (the owner pays their pull's fee and tip, decided
 *    2026-11-13), within the pull's budget and without a priority fee; the
 *    passkey check; the pull (`dlmm_withdraw_all`) for the member's own
 *    wallet and token, with exactly the accounts Bench derives
 *    itself and bench_payer as its payer; and, where pulls go through Jito,
 *    one tip from the owner after it, within the limits. bench_payer signs
 *    only as the pull's payer: nothing else can ride along on it.
 * 2. It carries the member's own signature, and no other.
 * 3. It is simulated on the server's RPC, as the member sent it, and
 *    bench_payer must come out of the simulation with exactly the lamports
 *    it went in with (payerMovement): it only lends the rent of the pull's
 *    wrapped-SOL account, which the program pays back, and on DLMM Pro that
 *    of the pull's temporary order, which DLMM Pro pays back.
 * 4. Only then does bench_payer sign. The pull is handed over
 *    (pull-submitter.ts) and followed until it has landed or can't anymore.
 *
 * The program needs no signature of Bench's for a pull, so none of this can
 * keep an owner from pulling: without Bench, a wallet of their own lends
 * the rent.
 *
 * Nothing about a pull is kept. No database row, and no log line, not even a
 * refusal's code: until a pull has landed, nothing at Bench may show that one
 * is being tried. The signed bytes live only in this call, and the answer
 * goes to the owner's browser alone. A pull that didn't land is never sent
 * again later: the owner approves a new one with the passkey.
 */

/**
 * The most a relayed pull may budget (its v1 message config). The browser
 * asks for 450,000 compute units (app/lib/dlmm/pull.ts); the cap leaves
 * room to raise that without changing the relay.
 */
export const MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT = 600_000;
export const MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE =
  DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT;

/** An SPL Token account's size: the pull's wrapped-SOL account's, whose rent bench_payer lends. */
const TOKEN_ACCOUNT_SIZE = 165;

export type PullErrorCode =
  | "signed_out"
  | "rate_limited"
  | "no_wallet"
  /** The member has no token on-chain: it opens with their first connection. */
  | "no_token"
  /** The token hasn't launched: there is nothing to pull yet. */
  | "not_live"
  /** A retired token (app/lib/amm/venue.ts: RetiredTokenError): it can't be pulled here. */
  | "retired"
  | "bad_transaction"
  | "not_own_wallet"
  | "simulation_failed"
  /**
   * In simulation, DLMM Pro refused the pull because Meteora's switch over
   * the whole of DLMM Pro has a group it needs off (app/lib/dlmm/circuit-
   * breaker.ts): `ActionDisabled`, read by its name and its number as
   * Anchor logs it, since Bench's own errors share the number. The owner's
   * page says the pause before a pull is asked for; this is a switch that
   * went off since.
   */
  | "pool_paused"
  /** In simulation, bench_payer didn't end with exactly what it had (payerMovement). */
  | "payer_changed"
  /** Not handed over, so nothing happened: try again. */
  | "not_sent"
  /** The server's RPC didn't answer, or didn't say what the pull does to bench_payer. */
  | "send_failed";

/** HTTP statuses for the route. */
export const PULL_STATUS: Record<PullErrorCode, number> = {
  signed_out: 401,
  rate_limited: 429,
  no_wallet: 403,
  no_token: 404,
  not_live: 409,
  retired: 410,
  bad_transaction: 400,
  not_own_wallet: 403,
  simulation_failed: 422,
  pool_paused: 503,
  payer_changed: 422,
  not_sent: 503,
  send_failed: 502,
};

export class PullError extends Error {
  readonly status: number;
  constructor(
    readonly code: PullErrorCode,
    message: string,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "PullError";
    this.status = PULL_STATUS[code];
  }
}

export type PullResult =
  /** The pull is on-chain. */
  | { status: "landed"; signature: Signature }
  /**
   * It landed and the program refused it: the owner paid the fee, nothing
   * else happened. Only where pulls don't go through Jito, which includes no
   * failing transaction.
   */
  | { status: "failed"; signature: Signature }
  /** Its blockhash ran out before any block took it: nothing happened. */
  | { status: "expired" }
  /** Bench couldn't read the chain in the end: the token's page shows whether it landed. */
  | { status: "unknown"; signature: Signature };

/** What a simulation of the pull answered, as the relay reads it. */
export type PullSimulation = {
  err: unknown;
  logs: readonly string[] | null;
  /**
   * Every account's lamports before and after the simulated pull, in the
   * message's order, from the same bank; null where the node doesn't give
   * them (Agave gives them since 3.0, Surfpool doesn't).
   */
  balances: { before: readonly bigint[]; after: readonly bigint[] } | null;
  /** bench_payer's lamports after the simulated pull; null where the node doesn't say. */
  benchPayerAfter: bigint | null;
  /**
   * Only where the relay watched accounts (a DLMM Pro pull: the temporary
   * order's three): their lamports after the simulated pull, in the order
   * asked, 0 for an account closed; null where the node doesn't say.
   */
  watchedAfter?: readonly bigint[] | null;
};

/** The RPC call the relay itself makes; tests replace it. */
export type PullRelayRpc = {
  /**
   * Without signature checks: bench_payer's isn't there yet, by design. The
   * relay checks the member's signature itself. At "confirmed", with
   * `benchPayer`'s account and the `watch`ed ones after the simulation
   * asked for.
   */
  simulate(
    transaction: Base64EncodedWireTransaction,
    benchPayer: Address,
    watch?: readonly Address[]
  ): Promise<PullSimulation>;
};

export type PullRelayDependencies = {
  /** The chain at "confirmed", on the server's RPC. */
  accounts: AccountReader;
  /** The member's own wallet, decrypted from their row (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Rate limit per member (pull-runtime.ts). */
  allow?(memberId: string): boolean;
  /** The payer of every relayed pull; signs here only, after the simulation. */
  benchPayer: MessageSigner;
  rpc: PullRelayRpc;
  submitter: PullSubmitter;
  /**
   * Whether a pull carries Jito's tip: true where pulls go through Jito,
   * false where Jito doesn't run. A pull of the other kind is refused.
   */
  tip: boolean;
  programAddress?: Address;
  /** Milliseconds, for the request's budget (PULL_RELAY_BUDGET_MS); tests inject. */
  nowMs?: () => number;
};

/**
 * How long a relayed pull may take in all: its route allows 120 seconds
 * (app/api/pull/relay/route.ts), and the rest is a margin. The submitter is
 * handed what is left of it once the pull is checked and simulated, and
 * every RPC call has its own limit (pull-runtime.ts; the second review's
 * H-33). A pull's blockhash lasts about a minute after the browser read it,
 * so a pull still followed at the end answers "unknown": it may still land.
 */
export const PULL_RELAY_BUDGET_MS = 110_000;

const badTransaction = (message: string) =>
  new PullError("bad_transaction", message);

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/** Refuses a budget that's missing, over the caps, or asks for more heap. */
function checkBudget(
  config: V1TransactionConfig | undefined,
  maxComputeUnits: number
) {
  const {
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    priorityFeeLamports,
    heapSize,
  } = config ?? {};
  if (!computeUnitLimit || computeUnitLimit > maxComputeUnits)
    throw badTransaction(
      `The transaction must set a compute unit limit of at most ${maxComputeUnits}`
    );
  if (
    !loadedAccountsDataSizeLimit ||
    loadedAccountsDataSizeLimit > MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE
  )
    throw badTransaction(
      `The transaction must set a loaded accounts data size limit of at most ${MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE} bytes`
    );
  // Bench's pages set no priority fee on a pull, and this relay takes none
  // (decided 2026-11-13, step 10; the close alone carries a fee, Bench's
  // own, since 2026-11-30): where a pull goes through Jito, its tip is
  // what gets it in first.
  if (priorityFeeLamports !== undefined)
    throw badTransaction("A pull carries no priority fee");
  if (heapSize !== undefined)
    throw badTransaction("A pull doesn't need a larger heap");
}

/** What a member's pull must be, derived on the server. */
export type ExpectedPull = {
  benchPayer: Address;
  /**
   * The token's owner: the fee payer, and the tip's source. The relay
   * passes the member's wallet from the database, whose token state must
   * name it (relayPull, the second review's H-35).
   */
  owner: Address;
  /** The member's wallet, from the database: the pull's owner, the other signer. */
  wallet: Address;
  /** The wallet's token and its pool, from the chain. */
  mint: Address;
  pool: Address;
  /** Whether it must carry Jito's tip. */
  tip: boolean;
  /**
   * The pool's accounts, as the chain names them: from the token's DLMM Pro
   * record. The pull must be `dlmm_withdraw_all` on them.
   */
  dlmm: DlmmPoolAccounts;
};

/**
 * Checks that a transaction is exactly the expected member's pull, and
 * returns its blockhash and its accounts:
 * - a version 1 message a cluster can read as kit does (malformedV1Message),
 *   with both limits within the caps and no priority fee;
 * - one passkey check of one signature, with no accounts;
 * - the pull, `dlmm_withdraw_all` on the pool's accounts the chain names
 *   (`expected.dlmm`), the same instruction, account for account and byte for
 *   byte, that Bench builds for this wallet, token and pool with the approval
 *   the transaction carries: bench_payer as its payer;
 * - paid by the token's owner: the fee payer is the owner;
 * - with `tip`: after it, one transfer from the owner to one of Jito's tip
 *   accounts, within the limits, naming Jito's marker; without: no third
 *   instruction;
 * - no account that these don't use, no signer besides bench_payer and the
 *   wallet, and nothing writable that these don't write.
 * So bench_payer is named by the pull alone, as its payer.
 */
export async function checkPullTransaction(
  transaction: Transaction,
  expected: ExpectedPull,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ blockhash: Blockhash; accounts: readonly Address[] }> {
  // A version 1 message a cluster reads as kit does, or nothing
  // (../chain/v1-message.ts: decodeV1Message).
  const compiled = decodeV1Message(transaction, badTransaction);
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  // The token's pool, as the chain named it to the caller, and its pull.
  const { dlmm } = expected;
  const pullName = "dlmm_withdraw_all";
  checkBudget(message.config, MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT);

  const instructions = message.instructions as readonly Instruction[];
  if (instructions.length !== (expected.tip ? 3 : 2))
    throw badTransaction(
      expected.tip
        ? `A pull is exactly the passkey check, ${pullName} and the tip`
        : `A pull is exactly the passkey check and ${pullName}`
    );
  const [check, pull, tip] = instructions;

  // The passkey check. The program reads what it verified; here only what
  // the fee payer would pay for: every signature in it costs a fee.
  if (
    check.programAddress !== SECP256R1_PROGRAM_ADDRESS ||
    check.accounts?.length ||
    check.data?.[0] !== 1
  )
    throw badTransaction(
      "The first instruction must be the passkey check: one secp256r1 signature, no accounts"
    );

  // The pull, rebuilt here for the member's own wallet and token.
  const data = pull.data ?? new Uint8Array();
  if (
    pull.programAddress !== programAddress ||
    !startsWith(data, DLMM_WITHDRAW_ALL_DISCRIMINATOR)
  )
    throw badTransaction(`The second instruction must be ${pullName}`);
  let approval: PasskeyApprovalArgs;
  try {
    const [decoded, end] = getDlmmWithdrawAllInstructionDataDecoder().read(
      data,
      0
    );
    if (end !== data.length) throw new Error("trailing bytes");
    approval = decoded.approval;
  } catch {
    throw badTransaction(`The ${pullName} instruction's data can't be read`);
  }
  const { instruction: want } = await pullPlanFor(
    {
      venue: { amm: "dlmm", mint: expected.mint, pool: expected.pool },
      dlmm,
    },
    { payer: expected.benchPayer, owner: expected.wallet, approval },
    programAddress
  );
  const wantAccounts = want.accounts ?? [];
  const gotAccounts = pull.accounts ?? [];
  // The owner is the pull's second account.
  if (gotAccounts[1] && gotAccounts[1].address !== expected.wallet)
    throw new PullError(
      "not_own_wallet",
      "The transaction is for another wallet than the member's"
    );
  if (
    gotAccounts.length !== wantAccounts.length ||
    !wantAccounts.every(
      (account, i) =>
        gotAccounts[i].address === account.address &&
        gotAccounts[i].role === account.role
    ) ||
    !sameBytes(data, want.data ?? new Uint8Array())
  )
    throw badTransaction(
      `The ${pullName} instruction isn't the one for the member's token`
    );

  // The owner pays the fee: bench_payer, the pull's payer, pays nothing.
  if (compiled.staticAccounts[0] !== expected.owner)
    throw badTransaction(
      "The fee payer must be the token's owner: the owner pays their pull's fee"
    );

  // The tip: the owner's, to Jito, within the limits, after the pull.
  const named = new Set<Address>([
    expected.benchPayer,
    SECP256R1_PROGRAM_ADDRESS,
    programAddress,
    ...wantAccounts.map((account) => account.address),
  ]);
  // What the tip may write: from the tip Bench builds itself, not from the
  // message, so the writable rule below holds its roles too.
  let tipAccounts: Instruction["accounts"] = [];
  if (expected.tip) {
    const parsed = parseTipInstruction(tip);
    if (!parsed || parsed.payer !== expected.owner)
      throw badTransaction(
        "The third instruction must be the tip: a transfer from the owner's wallet to one of Jito's tip accounts, within the limits, naming Jito's marker"
      );
    named.add(tip.programAddress);
    for (const account of tip.accounts ?? []) named.add(account.address);
    tipAccounts = getTipInstruction(parsed).accounts;
  }

  // Nothing else: no account the pull doesn't use, no further signer, and
  // nothing writable that the pull and the tip don't write (the
  // programs' own accounts included).
  const accounts = compiled.staticAccounts;
  if (
    accounts.length !== named.size ||
    accounts.some((account) => !named.has(account))
  )
    throw badTransaction("The transaction names accounts a pull doesn't use");
  const {
    numSignerAccounts,
    numReadonlySignerAccounts,
    numReadonlyNonSignerAccounts,
  } = compiled.header;
  const signers = accounts.slice(0, numSignerAccounts);
  if (
    signers.length !== 2 ||
    !signers.includes(expected.benchPayer) ||
    !signers.includes(expected.wallet)
  )
    throw badTransaction("The transaction has unexpected signers");
  const written = new Set<Address>(
    [...wantAccounts, ...(tipAccounts ?? [])]
      .filter((account) => isWritableRole(account.role))
      .map((account) => account.address)
  );
  const writable = (index: number) =>
    index < numSignerAccounts
      ? index < numSignerAccounts - numReadonlySignerAccounts
      : index < accounts.length - numReadonlyNonSignerAccounts;
  if (
    accounts.some((account, index) => writable(index) !== written.has(account))
  )
    throw badTransaction(
      `Only what ${pullName} and the tip write may be writable`
    );

  return {
    blockhash: compiled.lifetimeToken as string as Blockhash,
    accounts,
  };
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
 * What the simulated pull did to bench_payer's lamports (`moved`: what it
 * held after less what it held before) and what it may do (`allowed`).
 *
 * bench_payer lends the rent of the pull's wrapped-SOL account, and the
 * program pays that rent back in full before the pull ends, so it
 * must end with exactly what it had: `allowed` is 0. But Anchor creates
 * that account with whatever already lies at its address, so where someone
 * sent lamports there, bench_payer lends that much less and is still paid
 * the whole rent back: it ends higher by what lay there, the rent at most,
 * and `allowed` is that. Refusing it would let anyone stop an owner's pulls
 * through Bench by sending lamports to that address.
 *
 * The balances are the simulation's own where the node gives them: before
 * and after in the same bank. Where it doesn't (Surfpool), bench_payer's
 * lamports after the simulation are held against what it and that address
 * hold now, read right after. Another of Bench's transactions landing in
 * between moves that reading: mostly the pull is then refused, never
 * signed; it could make a loss look allowed only for a pull that cost
 * bench_payer something in the simulation, which the instruction checked
 * above rules out (the program refuses any pull that would). Null where
 * nothing says what bench_payer holds after.
 *
 * On DLMM Pro bench_payer also lends the rent of the pull's temporary
 * order's three accounts (`order`), when the pull makes an order: DLMM Pro
 * creates them from what lies there and the lender's lamports, and closes
 * them again to the lender, whole. So where lamports lay at those addresses
 * the lender ends higher by exactly that if the pull made an order, and the
 * addresses keep them if it made none (on the floor, or with dust left).
 * Measured to the lamport against mainnet's DLMM Pro for gifts below, at
 * and above each account's rent (2026-11-21, parts 7-9 of the DLMM Pro
 * build, run 3). Each order account must end closed or untouched, and not
 * some of each: an order is made whole or not at all. Where the node gives
 * no balances the simulation is asked for those accounts after the pull
 * (`watchedAfter`); where it doesn't say either, bench_payer may end at
 * either of the two values an order or none would leave it with.
 */
async function payerMovement(
  simulation: PullSimulation,
  accounts: readonly Address[],
  watched: {
    benchPayer: Address;
    pullWsol: Address;
    order: readonly Address[];
  },
  reader: AccountReader
): Promise<{ moved: bigint; allowed: readonly bigint[] } | null> {
  const payerAt = accounts.indexOf(watched.benchPayer);
  const wsolAt = accounts.indexOf(watched.pullWsol);
  const orderAt = watched.order.map((address) => accounts.indexOf(address));
  const rent = await reader.minimumBalance(TOKEN_ACCOUNT_SIZE);
  /** What bench_payer gets back of the wrapped-SOL account's rent beyond what it lent: the gift there, up to the rent. */
  const lent = (lying: bigint) => (lying < rent ? lying : rent);
  /** What the order's accounts gave bench_payer: everything that lay there, if they were closed; nothing, if untouched. */
  const fromOrder = (
    before: readonly bigint[],
    after: readonly bigint[]
  ): bigint | null => {
    let back = 0n;
    let closed = false;
    let untouched = false;
    for (const [index, was] of before.entries()) {
      const is = after[index];
      if (is !== 0n && is !== was) return null;
      if (was > 0n && is === 0n) closed = true;
      if (was > 0n && is === was) untouched = true;
      back += was - is;
    }
    return closed && untouched ? null : back;
  };

  const { balances } = simulation;
  if (
    balances &&
    payerAt >= 0 &&
    wsolAt >= 0 &&
    orderAt.every((at) => at >= 0) &&
    balances.before.length === accounts.length &&
    balances.after.length === accounts.length
  ) {
    const moved = balances.after[payerAt] - balances.before[payerAt];
    const back = fromOrder(
      orderAt.map((at) => balances.before[at]),
      orderAt.map((at) => balances.after[at])
    );
    return {
      moved,
      allowed: back === null ? [] : [lent(balances.before[wsolAt]) + back],
    };
  }
  if (simulation.benchPayerAfter === null) return null;
  const [payer, wsol, ...lying] = await reader.getAccounts([
    watched.benchPayer,
    watched.pullWsol,
    ...watched.order,
  ]);
  if (!payer) return null;
  const moved = simulation.benchPayerAfter - payer.lamports;
  const base = lent(wsol?.lamports ?? 0n);
  if (watched.order.length === 0) return { moved, allowed: [base] };
  const before = lying.map((account) => account?.lamports ?? 0n);
  const after = simulation.watchedAfter;
  if (after && after.length === before.length) {
    const back = fromOrder(before, after);
    return { moved, allowed: back === null ? [] : [base + back] };
  }
  const all = before.reduce((sum, lamports) => sum + lamports, 0n);
  return { moved, allowed: [base, base + all] };
}

/**
 * Checks, simulates, signs and submits one member's pull, and follows it
 * until it has landed or can't anymore. Throws `PullError` for a pull Bench
 * refuses or couldn't hand over; nothing has happened then.
 */
export async function relayPull(
  request: {
    memberId: string;
    transaction: string;
    /**
     * The pull's blockhash's last valid block height, as the owner's browser
     * read it with the blockhash: the submitter decides by it that the pull
     * can't land any more (pull-submitter.ts; the second review's H-17). A
     * wrong one hurts only the owner's own pull.
     */
    lastValidBlockHeight: bigint;
  },
  deps: PullRelayDependencies
): Promise<PullResult> {
  const started = (deps.nowMs ?? Date.now)();
  if (deps.allow && !deps.allow(request.memberId))
    throw new PullError(
      "rate_limited",
      "Too many requests; try again in a few minutes"
    );
  const wallet = await deps.memberWallet(request.memberId);
  if (!wallet) throw new PullError("no_wallet", "No wallet for this member");

  const transaction = decodeWireTransaction(
    request.transaction,
    badTransaction
  );

  // The member's token and its pool, as the chain has them.
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  let state, live;
  try {
    state = await readTokenState(deps.accounts, wallet, programAddress);
    // The token state at the wallet's own address names the wallet as its
    // owner, or it is no token of the wallet's: the fee payer and the tip's
    // source are the member's wallet from the database, never what an RPC
    // answered (the second review's H-35).
    if (state && state.owner !== wallet) state = null;
    live =
      state && state.phase === SalePhase.Live
        ? await readTokenVenue(deps.accounts, state.mint, programAddress)
        : null;
  } catch (error) {
    if (error instanceof RetiredTokenError)
      throw new PullError(
        "retired",
        "This token was retired when Bench moved to DLMM Pro: it can't be pulled here any more"
      );
    throw new PullError("send_failed", "The chain couldn't be read");
  }
  if (!state) throw new PullError("no_token", "This wallet has no token");
  if (!live)
    throw new PullError(
      "not_live",
      "The token hasn't launched: there is nothing to pull"
    );
  const { record } = live;
  const dlmm = live.dlmm.accounts;

  const benchPayer = deps.benchPayer.address;
  const { blockhash, accounts } = await checkPullTransaction(
    transaction,
    {
      benchPayer,
      owner: wallet,
      wallet,
      mint: state.mint,
      pool: record.pool,
      tip: deps.tip,
      dlmm,
    },
    programAddress
  );
  await checkMemberSignature(transaction, wallet, benchPayer);

  // The pull also lends the rent of its temporary order's three accounts,
  // and the simulation is asked what they hold afterwards.
  const order = await findDlmmOrderAddresses(
    {
      mint: state.mint,
      tokenState: (
        await findTokenStatePda({ owner: wallet }, { programAddress })
      )[0],
    },
    programAddress
  );
  const watched = [order.orderNftMint, order.orderNftAccount, order.limitOrder];

  // As the member sent it: bench_payer signs only what passed.
  let simulation: PullSimulation;
  try {
    const wire = getBase64EncodedWireTransaction(transaction);
    simulation = await deps.rpc.simulate(wire, benchPayer, watched);
  } catch {
    throw new PullError("send_failed", "The RPC didn't answer the simulation");
  }
  if (simulation.err && loggedActionDisabled(simulation.logs))
    throw new PullError(
      "pool_paused",
      "Meteora has the pool's actions switched off right now: nothing was sent"
    );
  if (simulation.err)
    throw new PullError(
      "simulation_failed",
      "The pull failed in simulation",
      simulation.logs ?? undefined
    );

  // bench_payer only lends: it ends where it began, or higher by exactly
  // what others had sent to the addresses it lent rent for.
  const { pullWsol } = await findPullAccounts(
    { owner: wallet, mint: state.mint },
    { programAddress }
  );
  let movement;
  try {
    movement = await payerMovement(
      simulation,
      accounts,
      { benchPayer, pullWsol, order: watched },
      deps.accounts
    );
  } catch {
    throw new PullError("send_failed", "The chain couldn't be read");
  }
  if (!movement)
    throw new PullError(
      "send_failed",
      "Bench couldn't tell what the pull does to its payer"
    );
  if (!movement.allowed.includes(movement.moved))
    throw new PullError(
      "payer_changed",
      "In simulation the pull doesn't leave Bench's payer with what it had: Bench's payer only lends a rent that comes back"
    );

  const signed: Transaction = {
    ...transaction,
    signatures: {
      ...transaction.signatures,
      [benchPayer]: await deps.benchPayer.sign(
        new Uint8Array(transaction.messageBytes)
      ),
    },
  };
  const signature = getSignatureFromTransaction(signed);
  const outcome = await deps.submitter.submit(
    {
      wire: getBase64EncodedWireTransaction(signed),
      signature,
      blockhash,
      lastValidBlockHeight: request.lastValidBlockHeight,
    },
    // Within the route's time, whatever the reads before took (H-33).
    { deadline: started + PULL_RELAY_BUDGET_MS }
  );
  switch (outcome.status) {
    case "landed":
      return { status: "landed", signature };
    case "landed-with-error":
      return { status: "failed", signature };
    case "expired":
      return { status: "expired" };
    case "unknown":
      return { status: "unknown", signature };
    case "not-sent":
      throw new PullError(
        "not_sent",
        outcome.reason === "no-trusted-leader"
          ? "No validator Bench trusts was about to produce a block; try again"
          : outcome.reason === "refused"
            ? "The pull wasn't accepted for submission; try again"
            : "The pull couldn't be submitted; try again"
      );
  }
}
