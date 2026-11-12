/**
 * What anyone can do on a Bench token's DAMM v2 pool without Bench: buy,
 * sell, and put liquidity of their own into it. For the pull's end-to-end
 * test and its devnet run (tests/e2e/pull.e2e.test.ts), which need holders
 * and outside liquidity around a pull. Nothing in the app uses it.
 *
 * The swap itself, the trader's accounts, the pool's and the System
 * Program's transfer are the app's (app/lib/trade/instructions.ts), which
 * builds a member's trade from them. Here they are put together the way a
 * test wants them: the SOL wrapped once and left wrapped, a swap with no
 * minimum and no referral account, and a partial fill where one is asked
 * for. The position's instructions are built by hand from DAMM v2's IDL
 * (anchor/idls/cp_amm.json), as the Rust tests build them
 * (anchor/programs/bench/tests/common/pulls.rs): no Meteora SDK, which needs
 * web3.js v1. The trader's token accounts are their associated ones, and SOL
 * is wrapped the usual way (a transfer into the wrapped-SOL account, then
 * `sync_native`), so the same code runs on a surfnet and on devnet.
 */
import {
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getSyncNativeInstruction,
} from "@solana-program/token";
import {
  AccountRole,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU128Encoder,
  getU64Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionSigner,
} from "@solana/kit";
import type { DammPool } from "../../app/lib/damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import {
  findPoolAccounts,
  findTraderAccounts,
  getSwap2Instruction,
  getTransferInstruction,
  SWAP_EXACT_IN,
  SWAP_PARTIAL_FILL,
  type PoolRef,
} from "../../app/lib/trade/instructions";

export {
  findTraderAccounts,
  getTransferInstruction,
  SWAP_EXACT_IN,
  SWAP_PARTIAL_FILL,
  type PoolRef,
};

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

/** Anchor's instruction discriminators (anchor/idls/cp_amm.json). */
const CREATE_POSITION = [48, 215, 197, 153, 96, 203, 180, 133];
const ADD_LIQUIDITY = [181, 157, 89, 67, 143, 182, 52, 72];

const U64_MAX = 0xffff_ffff_ffff_ffffn;

const text = (value: string): ReadonlyUint8Array =>
  new TextEncoder().encode(value);
const readonly = (address: Address): AccountMeta => ({
  address,
  role: AccountRole.READONLY,
});
const writable = (address: Address): AccountMeta => ({
  address,
  role: AccountRole.WRITABLE,
});
const signing = (
  signer: TransactionSigner,
  role: AccountRole.READONLY_SIGNER | AccountRole.WRITABLE_SIGNER
): AccountSignerMeta => ({ address: signer.address, role, signer });

function bytes(...parts: ReadonlyUint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function damm(...seeds: ReadonlyUint8Array[]): Promise<Address> {
  const [address] = await getProgramDerivedAddress({
    programAddress: DAMM_V2_PROGRAM_ADDRESS,
    seeds,
  });
  return address;
}

/**
 * Creates the trader's two token accounts if they're missing and wraps
 * `lamports` of the trader's SOL (none if zero).
 */
export async function getFundTraderInstructions(input: {
  trader: TransactionSigner;
  mint: Address;
  lamports: bigint;
}): Promise<Instruction[]> {
  const { trader, mint, lamports } = input;
  const accounts = await findTraderAccounts(trader.address, mint);
  const create = (of: Address) =>
    getCreateAssociatedTokenIdempotentInstructionAsync({
      payer: trader,
      owner: trader.address,
      mint: of,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
  const instructions: Instruction[] = [
    await create(mint),
    await create(WSOL_MINT_ADDRESS),
  ];
  if (lamports > 0n)
    instructions.push(
      getTransferInstruction({ from: trader, to: accounts.wsol, lamports }),
      getSyncNativeInstruction({ account: accounts.wsol })
    );
  return instructions;
}

/**
 * One `swap2` on the pool between the trader's two token accounts: `amount`
 * of SOL in for a buy, of tokens in for a sell. With no minimum out and no
 * referral account: for tests on a pool nobody else trades.
 */
export function getSwapInstruction(
  ref: PoolRef,
  input: {
    trader: TransactionSigner;
    side: "buy" | "sell";
    amount: bigint;
    mode?: typeof SWAP_EXACT_IN | typeof SWAP_PARTIAL_FILL;
  }
): Promise<Instruction> {
  return getSwap2Instruction(ref, {
    trader: input.trader,
    side: input.side,
    amountIn: input.amount,
    minimumOut: 0n,
    referralAccount: null,
    mode: input.mode,
  });
}

/**
 * A position of the owner's own in the pool, holding `liquidity`:
 * `create_position` and `add_liquidity`, paid from the owner's two token
 * accounts. `nftMint` is a new keypair (the position's NFT), which signs too.
 * Returns the position's address with the instructions.
 */
export async function getOutsidePositionInstructions(
  ref: PoolRef,
  input: {
    owner: TransactionSigner;
    nftMint: TransactionSigner;
    liquidity: bigint;
  }
): Promise<{ position: Address; instructions: Instruction[] }> {
  const { owner, nftMint, liquidity } = input;
  const pool = await findPoolAccounts(ref);
  const accounts = await findTraderAccounts(owner.address, ref.mint);
  const nft = getAddressEncoder().encode(nftMint.address);
  const position = await damm(text("position"), nft);
  const nftAccount = await damm(text("position_nft_account"), nft);
  return {
    position,
    instructions: [
      {
        programAddress: DAMM_V2_PROGRAM_ADDRESS,
        accounts: [
          readonly(owner.address),
          signing(nftMint, AccountRole.WRITABLE_SIGNER),
          writable(nftAccount),
          writable(ref.pool),
          writable(position),
          readonly(pool.poolAuthority),
          signing(owner, AccountRole.WRITABLE_SIGNER),
          readonly(TOKEN_2022_PROGRAM_ADDRESS),
          readonly(SYSTEM_PROGRAM),
          readonly(pool.eventAuthority),
          readonly(DAMM_V2_PROGRAM_ADDRESS),
        ],
        data: new Uint8Array(CREATE_POSITION),
      },
      {
        programAddress: DAMM_V2_PROGRAM_ADDRESS,
        accounts: [
          writable(ref.pool),
          writable(position),
          writable(accounts.tokens),
          writable(accounts.wsol),
          writable(pool.tokenAVault),
          writable(pool.tokenBVault),
          readonly(ref.mint),
          readonly(WSOL_MINT_ADDRESS),
          readonly(nftAccount),
          signing(owner, AccountRole.READONLY_SIGNER),
          readonly(TOKEN_PROGRAM_ADDRESS),
          readonly(TOKEN_PROGRAM_ADDRESS),
          readonly(pool.eventAuthority),
          readonly(DAMM_V2_PROGRAM_ADDRESS),
        ],
        data: bytes(
          new Uint8Array(ADD_LIQUIDITY),
          getU128Encoder().encode(liquidity),
          // The most of either side it may take: whatever the liquidity needs.
          getU64Encoder().encode(U64_MAX),
          getU64Encoder().encode(U64_MAX)
        ),
      },
    ],
  };
}

/**
 * The liquidity `amount` base units of the token are worth as the token side
 * of a position between `sqrtLow` (the price they sit at) and `sqrtHigh`:
 * `floor(amount * sqrtLow * sqrtHigh / (sqrtHigh - sqrtLow))`, as the
 * program's `math::token_only_liquidity`.
 */
export function tokenOnlyLiquidity(
  amount: bigint,
  sqrtLow: bigint,
  sqrtHigh: bigint
): bigint {
  return (amount * sqrtLow * sqrtHigh) / (sqrtHigh - sqrtLow);
}

/**
 * The tokens a sale would take to bring the pool's price down to its
 * minimum: `liquidity * (price - min) / (price * min)`, rounded down.
 */
export function tokensToMinimum(pool: DammPool): bigint {
  const gap = pool.sqrtPrice - pool.sqrtMinPrice;
  return (pool.liquidity * gap) / pool.sqrtPrice / pool.sqrtMinPrice;
}
