/**
 * The fee claims of a Bench token on Meteora DLMM Pro (docs/dlmm-pro.md,
 * section 2, item 3): the owner's `dlmm_claim_fees`, which Bench prepares
 * and the owner's browser builds again to check it, and Bench's
 * `dlmm_collect_fees`, which anyone may send (../server/pull-upkeep.ts
 * sends Bench's). app/lib/amm/fees.ts is where the signing code finds the
 * claim.
 *
 * Both name the pool's accounts as the token's DLMM Pro record names them,
 * and DLMM Pro's refresh writes the pool, so the pool is writable here
 * (Bench checks that its price and liquidity didn't move). Neither names
 * the bitmap extension.
 *
 * No server-only code: the claim runs in the owner's browser too.
 */
import { createNoopSigner, type Address, type Instruction } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getDlmmClaimFeesInstructionAsync,
  getDlmmCollectFeesInstructionAsync,
} from "../../generated/bench";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "../chain/loaded-data";
import {
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "./bench-addresses";

/**
 * The claim's and the collection's budgets, stated in their version 1
 * message config. Measured in the program's tests against mainnet's DLMM
 * Pro build (LiteSVM, 2026-11-20): the claim 66,000 to 69,000 compute
 * units, the collection 65,000 to 73,000.
 */
export const DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT = 150_000;
export const DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT = 150_000;
/** Both load DLMM Pro, Bench's program and the token programs (../chain/loaded-data.ts). */
export const DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =
  SEVERAL_PROGRAMS_LOADED_DATA_LIMIT;

/** `dlmm_claim_fees` of `owner`'s token `mint`, paid by `payer` (Bench's payer in every claim Bench prepares). */
export async function buildDlmmClaimFeesInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    accounts: DlmmPoolAccounts;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const bench = await findDlmmTokenAccounts(input, programAddress);
  const pool = input.accounts;
  return await getDlmmClaimFeesInstructionAsync(
    {
      payer: createNoopSigner(input.payer),
      owner: createNoopSigner(input.owner),
      tokenState: bench.tokenState,
      launchRecord: bench.launchRecord,
      dlmmPool: bench.dlmmPoolRecord,
      mint: input.mint,
      tokenVault: bench.tokenVault,
      saleVault: bench.saleVault,
      pullWsol: bench.pullWsol,
      pool: pool.pool,
      reserveX: pool.reserveX,
      reserveY: pool.reserveY,
      position: pool.position,
      positionNftAccount: pool.positionNftAccount,
      tickArrayLower: pool.tickArrayLower,
      tickArrayUpper: pool.tickArrayUpper,
      eventAuthority: bench.eventAuthority,
      program: programAddress,
    },
    { programAddress }
  );
}

/**
 * `dlmm_collect_fees` of `owner`'s token `mint`, paid by `payer`: Bench's
 * half of the position's fees into Bench's fee account, the owner's half
 * left in the token's SOL vault. The token state can't be found from a
 * signer here (no owner signs), so it follows from `owner`.
 */
export async function buildDlmmCollectFeesInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    accounts: DlmmPoolAccounts;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const bench = await findDlmmTokenAccounts(input, programAddress);
  const pool = input.accounts;
  return await getDlmmCollectFeesInstructionAsync(
    {
      payer: createNoopSigner(input.payer),
      tokenState: bench.tokenState,
      launchRecord: bench.launchRecord,
      dlmmPool: bench.dlmmPoolRecord,
      mint: input.mint,
      tokenVault: bench.tokenVault,
      saleVault: bench.saleVault,
      pullWsol: bench.pullWsol,
      pool: pool.pool,
      reserveX: pool.reserveX,
      reserveY: pool.reserveY,
      position: pool.position,
      positionNftAccount: pool.positionNftAccount,
      tickArrayLower: pool.tickArrayLower,
      tickArrayUpper: pool.tickArrayUpper,
      eventAuthority: bench.eventAuthority,
      program: programAddress,
    },
    { programAddress }
  );
}
