import "server-only";
import {
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  isWritableRole,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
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
  getWithdrawAllInstructionDataDecoder,
  SalePhase,
  WITHDRAW_ALL_DISCRIMINATOR,
  type PasskeyApprovalArgs,
} from "../../generated/bench";
import { getTipInstruction, parseTipInstruction } from "../pull/jito";
import {
  buildWithdrawAllInstruction,
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../pull/transactions";
import type { MessageSigner } from "./bench-payer";
import { readLaunchRecord, readTokenState } from "./launch-chain";
import {
  decodeWireTransaction,
  malformedV1Message,
  RelayError,
  SECP256R1_PROGRAM_ADDRESS,
} from "./pull-key-relay";
import type { PullSubmitter } from "./pull-submitter";
import type { AccountReader } from "./token-chain";

/**
 * The owner's pull, relayed (docs/creator-withdrawal-model.md, Pull without
 * warning 3 to 5). The owner's browser builds the pull, approves it with the
 * passkey and signs it with the wallet (app/lib/pull). This is the one step
 * in which Bench sees it:
 *
 * 1. It must be exactly the member's own pull: a version 1 message paid by
 *    bench_payer, within the pull's budget; the passkey check; `withdraw_all`
 *    for the member's own wallet and token, with exactly the accounts Bench
 *    derives itself; and, where pulls go through Jito, one tip within the
 *    limits. Nothing else can ride along on Bench's payer.
 * 2. It carries the member's own signature, and no other.
 * 3. It is simulated on the server's RPC, as the member sent it.
 * 4. Only then does bench_payer sign. The pull is handed over
 *    (pull-submitter.ts) and followed until it has landed or can't anymore.
 *
 * The program needs no signature of Bench's for a pull, so none of this can
 * keep an owner from pulling: without Bench they pay the fee themselves.
 *
 * Nothing about a pull is kept. No database row, and no log line, not even a
 * refusal's code: until a pull has landed, nothing at Bench may show that one
 * is being tried. The signed bytes live only in this call, and the answer
 * goes to the owner's browser alone. A pull that didn't land is never sent
 * again later: the owner approves a new one with the passkey.
 */

/**
 * The most a relayed pull may budget (its v1 message config). The browser
 * asks for 300,000 compute units (app/lib/pull/transactions.ts); the cap
 * leaves room to raise that without changing the relay.
 */
export const MAX_PULL_COMPUTE_UNIT_LIMIT = 400_000;
export const MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE =
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT;

export type PullErrorCode =
  | "signed_out"
  | "rate_limited"
  | "no_wallet"
  /** The member has no token on-chain: it opens with their first connection. */
  | "no_token"
  /** The token hasn't launched: there is nothing to pull yet. */
  | "not_live"
  /** The last pull's restart is still owed (`reseed`): no pull until it has run. */
  | "restart_pending"
  | "bad_transaction"
  | "not_own_wallet"
  | "simulation_failed"
  /** Not handed over, so nothing happened: try again. */
  | "not_sent"
  /** The server's RPC didn't answer. */
  | "send_failed";

/** HTTP statuses for the route. */
export const PULL_STATUS: Record<PullErrorCode, number> = {
  signed_out: 401,
  rate_limited: 429,
  no_wallet: 403,
  no_token: 404,
  not_live: 409,
  restart_pending: 409,
  bad_transaction: 400,
  not_own_wallet: 403,
  simulation_failed: 422,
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
   * It landed and the program refused it: bench_payer paid the fee, nothing
   * else happened. Only where pulls don't go through Jito, which includes no
   * failing transaction.
   */
  | { status: "failed"; signature: Signature }
  /** Its blockhash ran out before any block took it: nothing happened. */
  | { status: "expired" }
  /** Bench couldn't read the chain in the end: the token's page shows whether it landed. */
  | { status: "unknown"; signature: Signature };

/** The RPC call the relay itself makes; tests replace it. */
export type PullRelayRpc = {
  /**
   * Without signature checks: bench_payer's isn't there yet, by design. The
   * relay checks the member's signature itself. At "confirmed".
   */
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
  }>;
};

export type PullRelayDependencies = {
  /** The chain at "confirmed", on the server's RPC. */
  accounts: AccountReader;
  /** The member's own wallet, decrypted from their row (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Rate limit per member (pull-runtime.ts). */
  allow?(memberId: string): boolean;
  /** Fee payer of every relayed pull; signs here only, after the simulation. */
  benchPayer: MessageSigner;
  rpc: PullRelayRpc;
  submitter: PullSubmitter;
  /**
   * Whether a pull carries Jito's tip: true where pulls go through Jito,
   * false where Jito doesn't run. A pull of the other kind is refused.
   */
  tip: boolean;
  programAddress?: Address;
};

const badTransaction = (message: string) =>
  new PullError("bad_transaction", message);

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/** Refuses a budget that's missing, over the caps, or asks for more heap. */
function checkBudget(config: V1TransactionConfig | undefined) {
  const {
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    priorityFeeLamports,
    heapSize,
  } = config ?? {};
  if (!computeUnitLimit || computeUnitLimit > MAX_PULL_COMPUTE_UNIT_LIMIT)
    throw badTransaction(
      `The transaction must set a compute unit limit of at most ${MAX_PULL_COMPUTE_UNIT_LIMIT}`
    );
  if (
    !loadedAccountsDataSizeLimit ||
    loadedAccountsDataSizeLimit > MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE
  )
    throw badTransaction(
      `The transaction must set a loaded accounts data size limit of at most ${MAX_PULL_LOADED_ACCOUNTS_DATA_SIZE} bytes`
    );
  // Bench pays the fee, and its pages set no priority fee: a member's own
  // client can't make Bench pay one (decided 2026-11-13, step 10).
  if (priorityFeeLamports !== undefined)
    throw badTransaction(
      "Bench pays this transaction's fee, so it carries no priority fee"
    );
  if (heapSize !== undefined)
    throw badTransaction("A pull doesn't need a larger heap");
}

/** What a member's pull must be, derived on the server. */
export type ExpectedPull = {
  benchPayer: Address;
  /** The member's wallet, from the database. */
  wallet: Address;
  /** The wallet's token and its pool, from the chain. */
  mint: Address;
  pool: Address;
  /** Whether it must carry Jito's tip. */
  tip: boolean;
};

/**
 * Checks that a transaction is exactly the expected member's pull, and
 * returns its blockhash:
 * - a version 1 message a cluster can read as kit does (malformedV1Message),
 *   paid by bench_payer, with both limits within the caps;
 * - one passkey check of one signature, with no accounts;
 * - `withdraw_all`, the same instruction, account for account and byte for
 *   byte, that Bench builds for this wallet, token and pool with the
 *   approval the transaction carries;
 * - with `tip`: one transfer from bench_payer to one of Jito's tip accounts,
 *   within the limits, naming Jito's marker; without: no third instruction;
 * - no account that these don't use, no signer besides bench_payer and the
 *   wallet, and nothing writable that these don't write.
 */
export async function checkPullTransaction(
  transaction: Transaction,
  expected: ExpectedPull,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ blockhash: Blockhash }> {
  let compiled;
  try {
    compiled = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    );
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  if (
    !sameBytes(
      getCompiledTransactionMessageEncoder().encode(compiled),
      transaction.messageBytes
    )
  )
    throw badTransaction("The transaction message has unexpected bytes");
  if (compiled.version !== 1)
    throw badTransaction("Only version 1 transactions are relayed");
  const malformed = malformedV1Message(compiled);
  if (malformed) throw badTransaction(malformed);
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  if (compiled.staticAccounts[0] !== expected.benchPayer)
    throw badTransaction("The fee payer must be Bench's payer");
  checkBudget(message.config);

  const instructions = message.instructions as readonly Instruction[];
  if (instructions.length !== (expected.tip ? 3 : 2))
    throw badTransaction(
      expected.tip
        ? "A pull is exactly the passkey check, withdraw_all and the tip"
        : "A pull is exactly the passkey check and withdraw_all"
    );
  const [check, pull, tip] = instructions;

  // The passkey check. The program reads what it verified; here only what
  // bench_payer would pay for: every signature in it costs a fee.
  if (
    check.programAddress !== SECP256R1_PROGRAM_ADDRESS ||
    check.accounts?.length ||
    check.data?.[0] !== 1
  )
    throw badTransaction(
      "The first instruction must be the passkey check: one secp256r1 signature, no accounts"
    );

  // withdraw_all, rebuilt here for the member's own wallet and token.
  const data = pull.data ?? new Uint8Array();
  if (
    pull.programAddress !== programAddress ||
    !startsWith(data, WITHDRAW_ALL_DISCRIMINATOR)
  )
    throw badTransaction("The second instruction must be withdraw_all");
  let approval: PasskeyApprovalArgs;
  try {
    const [decoded, end] = getWithdrawAllInstructionDataDecoder().read(data, 0);
    if (end !== data.length) throw new Error("trailing bytes");
    approval = decoded.approval;
  } catch {
    throw badTransaction("The withdraw_all instruction's data can't be read");
  }
  const want = await buildWithdrawAllInstruction(
    {
      payer: expected.benchPayer,
      owner: expected.wallet,
      mint: expected.mint,
      pool: expected.pool,
      approval,
    },
    programAddress
  );
  const wantAccounts = want.accounts ?? [];
  const gotAccounts = pull.accounts ?? [];
  // The owner is withdraw_all's second account.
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
      "The withdraw_all instruction isn't the one for the member's token"
    );

  // The tip: bench_payer's, to Jito, within the limits.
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
    if (!parsed || parsed.payer !== expected.benchPayer)
      throw badTransaction(
        "The third instruction must be the tip: a transfer from Bench's payer to one of Jito's tip accounts, within the limits, naming Jito's marker"
      );
    named.add(tip.programAddress);
    for (const account of tip.accounts ?? []) named.add(account.address);
    tipAccounts = getTipInstruction(parsed).accounts;
  }

  // Nothing else: no account the pull doesn't use, no further signer, and
  // nothing writable that withdraw_all and the tip don't write (the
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
      "Only what withdraw_all and the tip write may be writable"
    );

  return { blockhash: compiled.lifetimeToken as string as Blockhash };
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
 * Checks, simulates, signs and submits one member's pull, and follows it
 * until it has landed or can't anymore. Throws `PullError` for a pull Bench
 * refuses or couldn't hand over; nothing has happened then.
 */
export async function relayPull(
  request: { memberId: string; transaction: string },
  deps: PullRelayDependencies
): Promise<PullResult> {
  if (deps.allow && !deps.allow(request.memberId))
    throw new PullError(
      "rate_limited",
      "Too many requests; try again in a few minutes"
    );
  const wallet = await deps.memberWallet(request.memberId);
  if (!wallet) throw new PullError("no_wallet", "No wallet for this member");

  let transaction: Transaction;
  try {
    transaction = decodeWireTransaction(request.transaction);
  } catch (error) {
    throw badTransaction(
      error instanceof RelayError
        ? error.message
        : "The transaction can't be read"
    );
  }

  // The member's token and its pool, as the chain has them.
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  let state, record;
  try {
    state = await readTokenState(deps.accounts, wallet, programAddress);
    record =
      state && state.phase === SalePhase.Live
        ? await readLaunchRecord(deps.accounts, state.mint, programAddress)
        : null;
  } catch {
    throw new PullError("send_failed", "The chain couldn't be read");
  }
  if (!state) throw new PullError("no_token", "This wallet has no token");
  if (!record)
    throw new PullError(
      "not_live",
      "The token hasn't launched: there is nothing to pull"
    );
  if (record.restartPending)
    throw new PullError(
      "restart_pending",
      "The last pull's restart hasn't run yet: no pull until it has"
    );

  const { blockhash } = await checkPullTransaction(
    transaction,
    {
      benchPayer: deps.benchPayer.address,
      wallet,
      mint: state.mint,
      pool: record.pool,
      tip: deps.tip,
    },
    programAddress
  );
  await checkMemberSignature(transaction, wallet, deps.benchPayer.address);

  // As the member sent it: bench_payer signs only what passed.
  let simulation;
  try {
    simulation = await deps.rpc.simulate(
      getBase64EncodedWireTransaction(transaction)
    );
  } catch {
    throw new PullError("send_failed", "The RPC didn't answer the simulation");
  }
  if (simulation.err)
    throw new PullError(
      "simulation_failed",
      "The pull failed in simulation",
      simulation.logs ?? undefined
    );

  const signed: Transaction = {
    ...transaction,
    signatures: {
      ...transaction.signatures,
      [deps.benchPayer.address]: await deps.benchPayer.sign(
        new Uint8Array(transaction.messageBytes)
      ),
    },
  };
  const signature = getSignatureFromTransaction(signed);
  const outcome = await deps.submitter.submit({
    wire: getBase64EncodedWireTransaction(signed),
    signature,
    blockhash,
  });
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
