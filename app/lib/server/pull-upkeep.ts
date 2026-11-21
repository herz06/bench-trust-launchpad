import "server-only";
import { createNoopSigner, type Address, type Instruction } from "@solana/kit";
import {
  BENCH_ERROR__NO_RESTART_PENDING,
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_ERROR__PRICE_NOT_AT_MINIMUM,
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
  getCollectFeesInstruction,
  getReseedInstruction,
  getSweepTreasuryInstructionAsync,
} from "../../generated/bench";
import { venueOf } from "../amm/venue";
import { findPullAccounts } from "../pull/accounts";
import {
  sendBenchTransaction,
  type PriorityFee,
  type SendDependencies,
  type SendOptions,
} from "./bench-sender";
import { readFeeState } from "./fee-chain";
import { readLaunchRecord, readTreasury } from "./launch-chain";
import type { AccountReader } from "./token-chain";
import { findBenchToken } from "./trusted-sale-access";

/**
 * What Bench's backend sends for live tokens, with nobody there to sign
 * (docs/creator-withdrawal-model.md, Pull and restart 4; Requirement 5;
 * Fees):
 *
 * - `reseed`: the restart a pull couldn't do, because outside liquidity took
 *   the half of the vault its price drop may sell. The program refuses it
 *   until holders' selling has brought the price to within a finishing sell
 *   of the pool's minimum, so Bench simply tries: "not yet" is the normal
 *   answer for a while.
 * - `collect_fees`: Bench's half of a token's trading fees, from the
 *   program's position to the program's account, without the owner. The
 *   owner's half waits in the token's SOL vault for their next claim or pull.
 * - `sweep_treasury`: Bench's share of the fees, from the program's account
 *   to the treasury in the settings.
 *
 * All three are permissionless Bench-only transactions (bench-sender.ts):
 * bench_payer pays and signs, nobody else signs. If Bench is down, anyone
 * can send any of them. The chain's state decides what is due; nothing here
 * logs, and outcomes are kinds and amounts, never a mint, a wallet or an RPC
 * error's text.
 */

/**
 * `reseed`'s v1 budget. Measured in LiteSVM on 2026-11-10 against mainnet's
 * DAMM v2 build: 86,806 compute units with a finishing sell. It loads DAMM v2
 * (2.2 MB of program data on mainnet), Bench's program and the SPL Token
 * program, like the pull.
 */
export const RESEED_COMPUTE_UNIT_LIMIT = 200_000;
export const RESEED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 8 * 1024 * 1024;
/**
 * A total per transaction, rising with each new blockhash: a restart isn't
 * urgent (the owner's position only starts earning again), but it competes
 * with whoever trades the token at that moment.
 */
export const RESEED_PRIORITY_FEE: PriorityFee = {
  startLamports: 5_000n,
  maxLamports: 200_000n,
};

/**
 * `collect_fees`'s v1 budget. Measured in LiteSVM on 2026-11-10 against
 * mainnet's DAMM v2 build: 55,400–56,900 compute units, 9 of the 64 entries
 * of the instruction trace, and 785 bytes as a version 1 transaction. It
 * loads DAMM v2, Bench's program and the SPL Token program, like `reseed`.
 */
export const COLLECT_COMPUTE_UNIT_LIMIT = 120_000;
export const COLLECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 8 * 1024 * 1024;
/**
 * A total per transaction, rising with each new blockhash, like a restart's:
 * a collection isn't urgent (the fees wait in the position), but it competes
 * with whoever trades the token at that moment.
 */
export const COLLECT_PRIORITY_FEE: PriorityFee = {
  startLamports: 5_000n,
  maxLamports: 200_000n,
};
/**
 * The job collects from a token once Bench's half of its fees has reached
 * this (0.01 SOL). A collection costs its fee: 5,000 lamports and the
 * priority fee, up to 205,000 in all. And it moves the owner's half out of
 * the position with Bench's, into the token's SOL vault, where it waits for
 * the owner's next claim or pull: it isn't moved for less.
 */
export const COLLECT_MIN_LAMPORTS = 10_000_000n;

/**
 * `sweep_treasury`'s v1 budget. Measured in LiteSVM on 2026-11-10: 7,978
 * compute units; loaded data is Bench's program and three small accounts.
 */
export const SWEEP_COMPUTE_UNIT_LIMIT = 20_000;
export const SWEEP_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;
/**
 * The job forwards the fees once this much has collected (0.05 SOL): a sweep
 * costs a 5,000-lamport fee, and the treasury is a multisig nobody wants a
 * stream of dust in.
 */
export const SWEEP_MIN_LAMPORTS = 50_000_000n;

export type UpkeepDependencies = {
  /** Reads the chain at "confirmed" (token-chain.ts: createAccountReader). */
  accounts: AccountReader;
  /** bench_payer and the RPC it sends through (bench-sender.ts). */
  sender: SendDependencies;
  programAddress?: Address;
  /** The sender's timing; tests inject a clock. */
  send?: SendOptions;
};

/** `reseed` for `owner`'s token `mint` and its `pool`, paid by `payer` (any fee payer: it is permissionless). */
export async function buildReseedInstruction(
  input: { payer: Address; owner: Address; mint: Address; pool: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const a = await findPullAccounts(input, { programAddress });
  return getReseedInstruction(
    {
      payer: createNoopSigner(input.payer),
      tokenState: a.tokenState,
      launchRecord: a.launchRecord,
      mint: input.mint,
      tokenVault: a.tokenVault,
      saleVault: a.saleVault,
      pullWsol: a.pullWsol,
      poolAuthority: a.poolAuthority,
      pool: input.pool,
      position: a.position,
      positionNftAccount: a.positionNftAccount,
      dammTokenAVault: a.dammTokenAVault,
      dammTokenBVault: a.dammTokenBVault,
      dammEventAuthority: a.dammEventAuthority,
    },
    { programAddress }
  );
}

/**
 * `collect_fees` for `owner`'s token `mint` and its `pool`, paid by `payer`
 * (any fee payer: it is permissionless). The owner's wallet only finds the
 * token's state: it isn't among the instruction's accounts.
 */
export async function buildCollectFeesInstruction(
  input: { payer: Address; owner: Address; mint: Address; pool: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const a = await findPullAccounts(input, { programAddress });
  return getCollectFeesInstruction(
    {
      payer: createNoopSigner(input.payer),
      tokenState: a.tokenState,
      launchRecord: a.launchRecord,
      mint: input.mint,
      tokenVault: a.tokenVault,
      saleVault: a.saleVault,
      pullWsol: a.pullWsol,
      benchFees: a.benchFees,
      poolAuthority: a.poolAuthority,
      pool: input.pool,
      position: a.position,
      positionNftAccount: a.positionNftAccount,
      dammTokenAVault: a.dammTokenAVault,
      dammTokenBVault: a.dammTokenBVault,
      dammEventAuthority: a.dammEventAuthority,
    },
    { programAddress }
  );
}

/** `sweep_treasury` to `treasury`, which must be the one in the settings. */
export async function buildSweepTreasuryInstruction(
  input: { treasury: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  return await getSweepTreasuryInstructionAsync(
    { treasury: input.treasury },
    { programAddress }
  );
}

type FailureKind =
  | "simulation-failed"
  | "landed-with-error"
  | "timeout"
  | "rpc-error"
  /** The chain couldn't be read. */
  | "chain-error";

export type ReseedOutcome =
  /** The position is restarted. */
  | { status: "reseeded" }
  /** No restart is owed: the token isn't live, or its restart has run. */
  | { status: "not-pending" }
  /** The price isn't close enough to the pool's minimum yet: the program refused, as it should. */
  | { status: "not-yet" }
  | { status: "failed"; kind: FailureKind | "no-token" };

/**
 * Whether a simulation's logs carry this error of Bench's program, by its
 * name and its number as Anchor logs them. The number alone could one day be
 * another program's: these instructions call DAMM v2, whose own errors are
 * numbered in the same range (they end at 6072 in cp_amm 0.2.5).
 */
const refusedWith = (
  logs: readonly string[] | undefined,
  name: string,
  code: number
) =>
  (logs ?? []).some((line) =>
    line.includes(`Error Code: ${name}. Error Number: ${code}.`)
  );

/**
 * Sends `reseed` for `mint` if its launch record says a restart is pending.
 * The simulation that precedes every send says whether the price is close
 * enough: "not-yet" sends nothing and costs nothing.
 */
export async function reseedToken(
  mint: Address,
  deps: UpkeepDependencies
): Promise<ReseedOutcome> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const pending = async () =>
    (await readLaunchRecord(deps.accounts, mint, programAddress)) ?? null;
  let record, token;
  try {
    record = await pending();
    if (!record?.restartPending) return { status: "not-pending" };
    token = await findBenchToken(deps.accounts, mint, programAddress);
  } catch {
    return { status: "failed", kind: "chain-error" };
  }
  if (!token) return { status: "failed", kind: "no-token" };

  const instruction = await buildReseedInstruction(
    {
      payer: deps.sender.benchPayer.address,
      owner: token.owner,
      mint,
      pool: record.pool,
    },
    programAddress
  );
  const outcome = await sendBenchTransaction(
    {
      instructions: [instruction],
      signers: [],
      computeUnitLimit: RESEED_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: RESEED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFee: RESEED_PRIORITY_FEE,
      // Restarted anyway (another sender, or a late landing).
      landed: async () => (await pending())?.restartPending === false,
    },
    deps.sender,
    deps.send
  );
  if (outcome.status !== "failed") return { status: "reseeded" };
  if (outcome.kind === "simulation-failed") {
    if (
      refusedWith(
        outcome.logs,
        "PriceNotAtMinimum",
        BENCH_ERROR__PRICE_NOT_AT_MINIMUM
      )
    )
      return { status: "not-yet" };
    if (
      refusedWith(
        outcome.logs,
        "NoRestartPending",
        BENCH_ERROR__NO_RESTART_PENDING
      )
    )
      return { status: "not-pending" };
  }
  return { status: "failed", kind: outcome.kind };
}

export type CollectOutcome =
  /**
   * Bench's half is in the program's fee account: `lamports`, as read just
   * before the send. Fees that came in since were collected with it.
   */
  | { status: "collected"; lamports: bigint }
  /** Bench's half of the position's fees is under the minimum: `lamports` stay in the position. */
  | { status: "below-threshold"; lamports: bigint }
  /** The program found nothing to collect: someone else collected in between. */
  | { status: "nothing" }
  | {
      status: "failed";
      /** "not-live": the mint has no launch record. "no-token": the record's token can't be found. */
      kind: FailureKind | "not-live" | "no-token";
    };

/** A live token as a collection names it: its owner's wallet finds its state, its launch record names its pool. */
type LiveToken = { owner: Address; mint: Address; pool: Address };

/**
 * Bench's half of the fees `token`'s position holds right now (fee-chain.ts):
 * already 0 if the program's fee account couldn't take it.
 */
async function readBenchHalf(
  token: LiveToken,
  deps: Pick<UpkeepDependencies, "accounts" | "programAddress">
): Promise<bigint> {
  const state = await readFeeState(
    deps.accounts,
    token,
    deps.programAddress ?? BENCH_PROGRAM_ADDRESS
  );
  return state.bench;
}

/**
 * What a collection would bring Bench from `token` right now: Bench's half
 * of the fees its position holds. 0 for a token without a launch record: it
 * isn't live, so it has no position. Throws if the chain can't be read, or
 * the record's pool and the position aren't DAMM v2's.
 */
export async function readCollectableFees(
  token: { owner: Address; mint: Address },
  deps: Pick<UpkeepDependencies, "accounts" | "programAddress">
): Promise<bigint> {
  const record = await readLaunchRecord(
    deps.accounts,
    token.mint,
    deps.programAddress ?? BENCH_PROGRAM_ADDRESS
  );
  if (!record) return 0n;
  // PLACEHOLDER until DLMM Pro's fees are read here (docs-index.md, step 11,
  // part 9): nothing to collect yet, never a failure, which three times in
  // a row would stop the settle job's collections for every token.
  if (venueOf(record).amm === "dlmm") return 0n;
  return await readBenchHalf({ ...token, pool: record.pool }, deps);
}

/**
 * Sends `collect_fees` for `mint` once Bench's half of its position's fees
 * has reached `minLamports` (default: COLLECT_MIN_LAMPORTS). Below that, and
 * while there is nothing for Bench at all, nothing is simulated or sent.
 */
export async function collectFees(
  mint: Address,
  deps: UpkeepDependencies,
  options: { minLamports?: bigint } = {}
): Promise<CollectOutcome> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const minLamports = options.minLamports ?? COLLECT_MIN_LAMPORTS;
  /** Whether a collection is worth sending; the program refuses one that brings Bench nothing. */
  const due = (lamports: bigint) => lamports > 0n && lamports >= minLamports;
  let token: LiveToken;
  let lamports: bigint;
  try {
    const record = await readLaunchRecord(deps.accounts, mint, programAddress);
    if (!record) return { status: "failed", kind: "not-live" };
    const found = await findBenchToken(deps.accounts, mint, programAddress);
    if (!found) return { status: "failed", kind: "no-token" };
    token = { owner: found.owner, mint, pool: record.pool };
    lamports = await readBenchHalf(token, deps);
  } catch {
    return { status: "failed", kind: "chain-error" };
  }
  if (!due(lamports)) return { status: "below-threshold", lamports };

  const instruction = await buildCollectFeesInstruction(
    { payer: deps.sender.benchPayer.address, ...token },
    programAddress
  );
  const outcome = await sendBenchTransaction(
    {
      instructions: [instruction],
      signers: [],
      computeUnitLimit: COLLECT_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: COLLECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFee: COLLECT_PRIORITY_FEE,
      // Collected anyway (another sender, or a late landing): Bench's half
      // of the position's fees is under the minimum again.
      landed: async () => !due(await readBenchHalf(token, deps)),
    },
    deps.sender,
    deps.send
  );
  if (outcome.status !== "failed") return { status: "collected", lamports };
  if (
    outcome.kind === "simulation-failed" &&
    refusedWith(
      outcome.logs,
      "NothingToCollect",
      BENCH_ERROR__NOTHING_TO_COLLECT
    )
  )
    return { status: "nothing" };
  return { status: "failed", kind: outcome.kind };
}

export type SweepOutcome =
  /** `lamports` went to the treasury. */
  | { status: "swept"; lamports: bigint }
  /** Less than the threshold has collected: `lamports` wait. */
  | { status: "below-threshold"; lamports: bigint }
  /** The admin hasn't set a treasury. */
  | { status: "no-treasury" }
  | {
      status: "failed";
      /** "treasury-below-rent": the treasury holds nothing and the sweep wouldn't make it rent-exempt (the program refuses that). */
      kind: FailureKind | "treasury-below-rent";
    };

/** What has collected in `["bench_fees"]` above its rent minimum, and the treasury it would go to. */
export async function readCollectedFees(
  deps: Pick<UpkeepDependencies, "accounts" | "programAddress">
): Promise<{ treasury: Address | null; lamports: bigint }> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const treasury = (await readTreasury(deps.accounts, programAddress)) ?? null;
  const [benchFees] = await findBenchFeesPda({ programAddress });
  const [account, minimum] = await Promise.all([
    deps.accounts.getAccount(benchFees),
    deps.accounts.minimumBalance(0),
  ]);
  const held = account?.lamports ?? 0n;
  return { treasury, lamports: held > minimum ? held - minimum : 0n };
}

/**
 * Forwards Bench's share of the fees to the treasury once at least
 * `minLamports` have collected (default: SWEEP_MIN_LAMPORTS).
 */
export async function sweepTreasury(
  deps: UpkeepDependencies,
  options: { minLamports?: bigint } = {}
): Promise<SweepOutcome> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const minLamports = options.minLamports ?? SWEEP_MIN_LAMPORTS;
  let collected, treasuryAccount, treasuryMinimum;
  try {
    collected = await readCollectedFees(deps);
    if (!collected.treasury) return { status: "no-treasury" };
    if (collected.lamports < minLamports || collected.lamports === 0n)
      return { status: "below-threshold", lamports: collected.lamports };
    treasuryAccount = await deps.accounts.getAccount(collected.treasury);
    treasuryMinimum = await deps.accounts.minimumBalance(
      treasuryAccount?.data.length ?? 0
    );
  } catch {
    return { status: "failed", kind: "chain-error" };
  }
  // Solana refuses a payment that leaves an account below its rent minimum,
  // and so does the program: nothing is sent that it would refuse.
  if ((treasuryAccount?.lamports ?? 0n) + collected.lamports < treasuryMinimum)
    return { status: "failed", kind: "treasury-below-rent" };

  const before = collected.lamports;
  const instruction = await buildSweepTreasuryInstruction(
    { treasury: collected.treasury },
    programAddress
  );
  const outcome = await sendBenchTransaction(
    {
      instructions: [instruction],
      signers: [],
      computeUnitLimit: SWEEP_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: SWEEP_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      // Forwarded anyway (another sender, or a late landing): less waits than before.
      landed: async () => (await readCollectedFees(deps)).lamports < before,
    },
    deps.sender,
    deps.send
  );
  if (outcome.status === "failed")
    return { status: "failed", kind: outcome.kind };
  return { status: "swept", lamports: before };
}
