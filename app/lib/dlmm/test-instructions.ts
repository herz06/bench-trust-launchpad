/**
 * TESTS ONLY. The accounts of Bench's three DLMM Pro instructions that a
 * relay co-signs or Bench sends (`dlmm_withdraw_all`, `dlmm_claim_fees`,
 * `dlmm_collect_fees`), written out by hand from the program's account
 * structs (anchor/programs/bench/src/instructions/dlmm/withdraw_all.rs,
 * fees.rs), each with its role, and every address derived here from raw
 * seeds: independent of the app's builders (pull.ts, claim.ts,
 * bench-addresses.ts), which the tests hold to these lists.
 */
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
} from "./program";

/** A role as a message names it: writable signer, writable, or read-only. */
export type Role = "WS" | "W" | "R";

/** `dlmm_withdraw_all`'s 36 accounts in order, with their roles. */
export const PULL_ACCOUNTS: readonly (readonly [string, Role])[] = [
  ["payer", "WS"],
  ["owner", "WS"],
  ["global", "R"],
  ["pullKeys", "W"],
  ["tokenState", "R"],
  ["launchRecord", "W"],
  ["dlmmPool", "R"],
  ["mint", "R"],
  ["wsolMint", "R"],
  ["tokenVault", "W"],
  ["saleVault", "W"],
  ["pullWsol", "W"],
  ["benchFees", "W"],
  ["pool", "W"],
  ["oracle", "W"],
  ["reserveX", "W"],
  ["reserveY", "W"],
  ["position", "W"],
  ["positionNftAccount", "R"],
  ["tickArrayLower", "W"],
  ["tickArrayUpper", "W"],
  ["bitmapExtension", "W"],
  ["orderNftMint", "W"],
  ["orderNftAccount", "W"],
  ["limitOrder", "W"],
  ["poolAuthority", "R"],
  ["dlmmEventAuthority", "R"],
  ["dlmmProgram", "R"],
  ["memoProgram", "R"],
  ["tokenProgram", "R"],
  ["token2022Program", "R"],
  ["associatedTokenProgram", "R"],
  ["systemProgram", "R"],
  ["instructions", "R"],
  ["eventAuthority", "R"],
  ["program", "R"],
];

/** `dlmm_claim_fees`'s 26 accounts in order, with their roles. */
export const CLAIM_ACCOUNTS: readonly (readonly [string, Role])[] = [
  ["payer", "WS"],
  ["owner", "WS"],
  ["tokenState", "R"],
  ["launchRecord", "R"],
  ["dlmmPool", "R"],
  ["mint", "R"],
  ["wsolMint", "R"],
  ["tokenVault", "W"],
  ["saleVault", "W"],
  ["pullWsol", "W"],
  ["benchFees", "W"],
  ["pool", "W"],
  ["reserveX", "W"],
  ["reserveY", "W"],
  ["position", "W"],
  ["positionNftAccount", "R"],
  ["tickArrayLower", "R"],
  ["tickArrayUpper", "R"],
  ["poolAuthority", "R"],
  ["dlmmEventAuthority", "R"],
  ["dlmmProgram", "R"],
  ["memoProgram", "R"],
  ["tokenProgram", "R"],
  ["systemProgram", "R"],
  ["eventAuthority", "R"],
  ["program", "R"],
];

/** `dlmm_collect_fees`'s 25 accounts in order: the claim's without the owner. */
export const COLLECT_ACCOUNTS: readonly (readonly [string, Role])[] =
  CLAIM_ACCOUNTS.filter(([name]) => name !== "owner").map(
    ([name, role]) =>
      // The payer is the collection's only signer.
      [name, role] as const
  );

const text = (value: string): ReadonlyUint8Array =>
  new TextEncoder().encode(value);
const key = (value: Address): ReadonlyUint8Array =>
  getAddressEncoder().encode(value);

async function pda(
  programAddress: Address,
  ...seeds: ReadonlyUint8Array[]
): Promise<Address> {
  const [found] = await getProgramDerivedAddress({ programAddress, seeds });
  return found;
}

/** A token as the program's record names its pool (anchor/programs/bench/tests/fixtures/dlmm.vectors.json: `tokens[]`). */
export type RecordedPool = {
  mint: string;
  owner: string;
  pool: string;
  oracle: string;
  reserveX: string;
  reserveY: string;
  position: string;
  positionNftAccount: string;
  floorTickArray: string;
  topTickArray: string;
};

/**
 * Every account the three instructions name for `token`, by name, derived
 * from raw seeds here: Bench's (under `program`), DLMM Pro's (the recorded
 * pool's own, its bitmap extension, the temporary order's), and the fixed
 * programs.
 */
export async function expectedAccounts(
  token: RecordedPool,
  signers: { payer: Address; owner: Address },
  program: Address
): Promise<Record<string, Address>> {
  const mint = token.mint as Address;
  const owner = signers.owner;
  const tokenState = await pda(program, text("token_state"), key(owner));
  const orderNftMint = await pda(
    program,
    text("dlmm_order_nft_mint"),
    key(mint)
  );
  const associatedTokenProgram =
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address;
  return {
    payer: signers.payer,
    owner,
    global: await pda(program, text("global")),
    pullKeys: await pda(program, text("pull_keys"), key(owner)),
    tokenState,
    launchRecord: await pda(program, text("launch"), key(mint)),
    dlmmPool: await pda(program, text("dlmm_pool"), key(mint)),
    mint,
    wsolMint: WSOL_MINT_ADDRESS,
    tokenVault: await pda(program, text("token_vault"), key(mint)),
    saleVault: await pda(program, text("sale_vault"), key(mint)),
    pullWsol: await pda(program, text("pull_wsol"), key(mint)),
    benchFees: await pda(program, text("bench_fees")),
    pool: token.pool as Address,
    oracle: token.oracle as Address,
    reserveX: token.reserveX as Address,
    reserveY: token.reserveY as Address,
    position: token.position as Address,
    positionNftAccount: token.positionNftAccount as Address,
    tickArrayLower: token.floorTickArray as Address,
    tickArrayUpper: token.topTickArray as Address,
    bitmapExtension: await pda(
      DLMM_PRO_PROGRAM_ADDRESS,
      text("bitmap"),
      key(token.pool as Address)
    ),
    orderNftMint,
    // The token state's associated Token-2022 account for the order's NFT.
    orderNftAccount: await pda(
      associatedTokenProgram,
      key(tokenState),
      key(TOKEN_2022_PROGRAM_ADDRESS),
      key(orderNftMint)
    ),
    limitOrder: await pda(
      DLMM_PRO_PROGRAM_ADDRESS,
      text("limit_order"),
      key(orderNftMint)
    ),
    poolAuthority: DLMM_POOL_AUTHORITY_ADDRESS,
    dlmmEventAuthority: DLMM_EVENT_AUTHORITY_ADDRESS,
    dlmmProgram: DLMM_PRO_PROGRAM_ADDRESS,
    memoProgram: MEMO_PROGRAM_ADDRESS,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    token2022Program: TOKEN_2022_PROGRAM_ADDRESS,
    associatedTokenProgram,
    systemProgram: "11111111111111111111111111111111" as Address,
    instructions: "Sysvar1nstructions1111111111111111111111111" as Address,
    eventAuthority: await pda(program, text("__event_authority")),
    program,
  };
}
