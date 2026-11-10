import "server-only";
import { createNoopSigner, type Address, type Instruction } from "@solana/kit";
import {
  BENCH_ERROR__NO_RESTART_PENDING,
  BENCH_ERROR__PRICE_NOT_AT_MINIMUM,
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
  getReseedInstruction,
  getSweepTreasuryInstructionAsync,
} from "../../generated/bench";
import { findPullAccounts } from "../pull/accounts";
import {
  sendBenchTransaction,
  type PriorityFee,
  type SendDependencies,
  type SendOptions,
} from "./bench-sender";
import { readLaunchRecord, readTreasury } from "./launch-chain";
import type { AccountReader } from "./token-chain";
import { findBenchToken } from "./trusted-sale-access";

/**
 * What Bench's backend sends after pulls, with nobody there to sign
 * (docs/creator-withdrawal-model.md, Pull and restart 4; Fees):
 *
 * - `reseed`: the restart a pull couldn't do, because outside liquidity took
 *   the half of the vault its price drop may sell. The program refuses it
 *   until holders' selling has brought the price to within a finishing sell
 *   of the pool's minimum, so Bench simply tries: "not yet" is the normal
 *   answer for a while.
 * - `sweep_treasury`: Bench's share of the fees, from the program's account
 *   to the treasury in the settings.
 *
 * Both are permissionless Bench-only transactions (bench-sender.ts):
 * bench_payer pays and signs, nobody else signs. If Bench is down, anyone
 * can send either. The chain's state decides what is due; nothing here logs,
 * and outcomes are kinds and amounts, never a mint, a wallet or an RPC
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

/** Whether a simulation's logs carry this error of Bench's program (Anchor logs its number). */
const refusedWith = (logs: readonly string[] | undefined, code: number) =>
  (logs ?? []).some((line) => line.includes(`Error Number: ${code}.`));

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
    if (refusedWith(outcome.logs, BENCH_ERROR__PRICE_NOT_AT_MINIMUM))
      return { status: "not-yet" };
    if (refusedWith(outcome.logs, BENCH_ERROR__NO_RESTART_PENDING))
      return { status: "not-pending" };
  }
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
