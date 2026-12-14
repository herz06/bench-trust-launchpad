import "server-only";
import type { Address, Instruction } from "@solana/kit";
import {
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
  getSweepTreasuryInstructionAsync,
} from "../../generated/bench";
import { BENCH_LOADED_DATA_LIMIT } from "../chain/loaded-data";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import { loggedActionDisabled } from "../dlmm/circuit-breaker";
import {
  buildDlmmCollectFeesInstruction,
  DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import {
  sendBenchTransaction,
  type PriorityFee,
  type SendDependencies,
  type SendOptions,
} from "./bench-sender";
import { readFeeState, UnrecognizedPoolError } from "./fee-chain";
import { readTreasury } from "./launch-chain";
import type { AccountReader } from "./token-chain";
import { readTokenVenue } from "./token-venue";
import { findBenchToken } from "./trusted-sale-access";

/**
 * What Bench's backend sends for live tokens, with nobody there to sign
 * (docs/creator-withdrawal-model.md, Requirement 5; Fees):
 *
 * - `dlmm_collect_fees`: Bench's half of a token's trading fees, from the
 *   program's position to the program's account, without the owner, with
 *   its own accounts and budget (app/lib/dlmm/claim.ts). The owner's half
 *   waits in the token's SOL vault for their next claim or pull.
 * - `sweep_treasury`: Bench's share of the fees, from the program's account
 *   to the treasury in the settings.
 *
 * Both are permissionless Bench-only transactions (bench-sender.ts):
 * bench_payer pays and signs, nobody else signs. If Bench is down, anyone
 * can send either. The chain's state decides what is due; nothing here
 * logs, and outcomes are kinds and amounts, never a mint, a wallet or an RPC
 * error's text.
 */

/**
 * A collection's priority fee, a total per transaction, rising with each
 * new blockhash: a collection isn't urgent (the fees wait in the position),
 * but it competes with whoever trades the token at that moment.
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
 * compute units; loaded data is Bench's program and three small accounts
 * (../chain/loaded-data.ts).
 */
export const SWEEP_COMPUTE_UNIT_LIMIT = 20_000;
export const SWEEP_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = BENCH_LOADED_DATA_LIMIT;
/**
 * The job forwards the fees once this much has collected (1 SOL): a sweep
 * costs a 5,000-lamport fee, and the treasury is a multisig nobody wants a
 * stream of small transfers in. 0.05 SOL until 2026-12-04, when the user
 * chose fewer, larger forwards ("yes make it 1 SOL"): at 0.05 SOL, a day of
 * 10 SOL in fees for Bench would have made about 200 of them. What waits
 * meanwhile stays in the program's fee account, which only `sweep_treasury`
 * empties, and only into the treasury.
 */
export const SWEEP_MIN_LAMPORTS = 1_000_000_000n;

export type UpkeepDependencies = {
  /** Reads the chain at "confirmed" (token-chain.ts: createAccountReader). */
  accounts: AccountReader;
  /** bench_payer and the RPC it sends through (bench-sender.ts). */
  sender: SendDependencies;
  programAddress?: Address;
  /** The sender's timing; tests inject a clock. */
  send?: SendOptions;
};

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

/**
 * Whether a simulation's logs carry this error of Bench's program, by its
 * name and its number as Anchor logs them. The number alone could one day be
 * another program's: these instructions call DLMM Pro, whose own errors are
 * numbered in the same range (6000 to 6055). DLMM Pro's own errors are
 * logged the same way, and read with it the same way.
 */
const refusedWith = (
  logs: readonly string[] | undefined,
  name: string,
  code: number
) =>
  (logs ?? []).some((line) =>
    line.includes(`Error Code: ${name}. Error Number: ${code}.`)
  );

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
  /**
   * Meteora's switch over the whole of DLMM Pro has a group a collection
   * needs off (fee-chain.ts: FeeState.claimsPaused), and DLMM Pro would
   * refuse it: nothing was sent. `lamports`, Bench's half, stay in the
   * position and are collected once the switch is on again.
   */
  | { status: "paused"; lamports: bigint }
  | {
      status: "failed";
      /**
       * "not-live": the mint has no launch record. "no-token": the record's
       * token can't be found. "unrecognized-pool": the chain answered, but
       * the token's DLMM Pro pool and position don't read as its own
       * (fee-chain.ts: UnrecognizedPoolError), that token's own matter.
       */
      kind: FailureKind | "not-live" | "no-token" | "unrecognized-pool";
    };

/**
 * A live token as a collection names it: its owner's wallet finds its state,
 * its launch record names its pool, and its DLMM Pro record names the
 * pool's other accounts (token-venue.ts).
 */
type LiveToken = {
  owner: Address;
  mint: Address;
  pool: Address;
  dlmm: DlmmPoolAccounts;
};

/** What a collection of a token would bring Bench, and whether it can be sent now. */
export type CollectableFees = {
  /** Bench's half of the fees the token's position holds. */
  lamports: bigint;
  /**
   * Meteora's switch over the whole of DLMM Pro has a group a collection
   * needs off (fee-chain.ts: FeeState.claimsPaused): DLMM Pro would refuse
   * one until it is on again.
   */
  paused: boolean;
};

/**
 * Bench's half of the fees `token`'s position holds right now (fee-chain.ts):
 * already 0 if the program's fee account couldn't take it, and 0 for a DLMM
 * Pro pool that DLMM Pro opened to everyone, which the program refuses
 * every collection of; and whether Meteora's switch lets it be collected.
 */
async function readBenchHalf(
  token: LiveToken,
  deps: Pick<UpkeepDependencies, "accounts" | "programAddress">
): Promise<CollectableFees> {
  const state = await readFeeState(
    deps.accounts,
    token,
    deps.programAddress ?? BENCH_PROGRAM_ADDRESS
  );
  return { lamports: state.bench, paused: state.claimsPaused === true };
}

/**
 * What a collection would bring Bench from `token` right now: Bench's half
 * of the fees its position holds. 0 for a token without a launch record: it
 * isn't live, so it has no position.
 *
 * Nothing to collect is no failure: three failures in a row stop the settle
 * job's collections of every token (launcher.ts). So a pool that DLMM Pro
 * opened reads as 0, and one a pull emptied as what its position
 * still counts, 0 once a pull has claimed it (fee-chain.ts). A pool Meteora
 * paused reads as any other: its fees can still be collected. While
 * Meteora's switch over the whole of DLMM Pro has collections off, the
 * fees read as they are, with `paused`: no failure either.
 *
 * Throws if the chain can't be read, for a token whose DLMM Pro record is
 * missing or names another pool, or a retired token (token-venue.ts), and, as
 * `UnrecognizedPoolError`, for a pool and a position that don't read as the
 * token's.
 */
export async function readCollectableFees(
  token: { owner: Address; mint: Address },
  deps: Pick<UpkeepDependencies, "accounts" | "programAddress">
): Promise<CollectableFees> {
  const live = await readTokenVenue(
    deps.accounts,
    token.mint,
    deps.programAddress ?? BENCH_PROGRAM_ADDRESS
  );
  if (!live) return { lamports: 0n, paused: false };
  return await readBenchHalf(
    { ...token, pool: live.record.pool, dlmm: live.dlmm.accounts },
    deps
  );
}

/**
 * Sends `dlmm_collect_fees` for `mint` once Bench's half of its position's
 * fees has reached `minLamports` (default: COLLECT_MIN_LAMPORTS). Below
 * that, and while there is nothing for Bench at all (a pool DLMM Pro opened
 * among them), nothing is simulated or sent; nor while Meteora's switch over
 * the whole of DLMM Pro has collections off ("paused").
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
  let paused: boolean;
  try {
    const live = await readTokenVenue(deps.accounts, mint, programAddress);
    if (!live) return { status: "failed", kind: "not-live" };
    const found = await findBenchToken(deps.accounts, mint, programAddress);
    if (!found) return { status: "failed", kind: "no-token" };
    token = {
      owner: found.owner,
      mint,
      pool: live.record.pool,
      dlmm: live.dlmm.accounts,
    };
    ({ lamports, paused } = await readBenchHalf(token, deps));
  } catch (error) {
    return {
      status: "failed",
      kind:
        error instanceof UnrecognizedPoolError
          ? "unrecognized-pool"
          : "chain-error",
    };
  }
  if (!due(lamports)) return { status: "below-threshold", lamports };
  if (paused) return { status: "paused", lamports };

  const payer = deps.sender.benchPayer.address;
  const instruction = await buildDlmmCollectFeesInstruction(
    { payer, owner: token.owner, mint, accounts: token.dlmm },
    programAddress
  );
  const outcome = await sendBenchTransaction(
    {
      instructions: [instruction],
      signers: [],
      computeUnitLimit: DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFee: COLLECT_PRIORITY_FEE,
      // Collected anyway (another sender, or a late landing): Bench's half
      // of the position's fees is under the minimum again.
      landed: async () => !due((await readBenchHalf(token, deps)).lamports),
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
  // Meteora's switch over the whole of DLMM Pro, switched off since the
  // read: DLMM Pro refused the collection's call into it.
  if (
    outcome.kind === "simulation-failed" &&
    loggedActionDisabled(outcome.logs)
  )
    return { status: "paused", lamports };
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
