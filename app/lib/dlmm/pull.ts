/**
 * The pull of a Bench token on Meteora DLMM Pro, `dlmm_withdraw_all`
 * (docs/dlmm-pro.md, section 2, item 4), as the owner's browser builds it
 * and Bench's relay builds it again to check it, byte for byte.
 * app/lib/amm/pull.ts is where the signing code finds it.
 *
 * Its 36 accounts: the owner and the lender of the rent (Bench's payer),
 * Bench's own accounts of the token, every DLMM Pro account of the pool as
 * the token's DLMM Pro record names it, the pool's bitmap extension (named
 * always; the program passes it on only when the pool says it exists), the
 * temporary order's three accounts as DLMM Pro derives them from the order
 * NFT's mint (the program takes no other address there), the programs, the
 * instructions sysvar, and the address the program signs its event with.
 *
 * No server-only code: it runs in the owner's browser.
 */
import { createNoopSigner, type Address, type Instruction } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getDlmmWithdrawAllInstructionAsync,
  type PasskeyApprovalArgs,
} from "../../generated/bench";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "../chain/loaded-data";
import {
  findDlmmOrderAddresses,
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "./bench-addresses";

/**
 * The pull's budget, stated in its version 1 message config. Measured in
 * the program's tests against mainnet's DLMM Pro build (LiteSVM,
 * 2026-11-20): 326,000 to 349,000 compute units, 345,000 with every address
 * the pull creates funded beforehand with the least anyone can send; the
 * searches for the temporary order's two addresses vary by token
 * (3,000 to 20,000). Decided 2026-11-20: 450,000.
 */
export const DLMM_PULL_COMPUTE_UNIT_LIMIT = 450_000;
/** The pull loads DLMM Pro, Bench's program and the token programs (../chain/loaded-data.ts). */
export const DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =
  SEVERAL_PROGRAMS_LOADED_DATA_LIMIT;

/**
 * `dlmm_withdraw_all` of `owner`'s token `mint`, its rent lent by `payer`
 * (Bench's payer in every pull Bench relays), with the pool's accounts from
 * the token's DLMM Pro record (bench-addresses.ts: dlmmPoolAccountsOf).
 */
export async function buildDlmmWithdrawAllInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    accounts: DlmmPoolAccounts;
    approval: PasskeyApprovalArgs;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const bench = await findDlmmTokenAccounts(input, programAddress);
  const order = await findDlmmOrderAddresses(
    { mint: input.mint, tokenState: bench.tokenState },
    programAddress
  );
  const pool = input.accounts;
  return await getDlmmWithdrawAllInstructionAsync(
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
      oracle: pool.oracle,
      reserveX: pool.reserveX,
      reserveY: pool.reserveY,
      position: pool.position,
      positionNftAccount: pool.positionNftAccount,
      tickArrayLower: pool.tickArrayLower,
      tickArrayUpper: pool.tickArrayUpper,
      bitmapExtension: pool.bitmapExtension,
      orderNftMint: order.orderNftMint,
      orderNftAccount: order.orderNftAccount,
      limitOrder: order.limitOrder,
      eventAuthority: bench.eventAuthority,
      program: programAddress,
      approval: input.approval,
    },
    { programAddress }
  );
}
