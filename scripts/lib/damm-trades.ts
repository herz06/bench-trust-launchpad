/**
 * What anyone can do on a Bench token's DAMM v2 pool without Bench: buy,
 * sell, and put liquidity of their own into it. For the pull's end-to-end
 * test and its devnet run (tests/e2e/pull.e2e.test.ts), which need holders
 * and outside liquidity around a pull. Nothing in the app uses it.
 *
 * The instructions are built by hand from DAMM v2's IDL
 * (anchor/idls/cp_amm.json), as the Rust tests build them
 * (anchor/programs/bench/tests/common/pulls.rs): no Meteora SDK, which needs
 * web3.js v1. The trader's token accounts are their associated ones, and SOL
 * is wrapped the usual way (a transfer into the wrapped-SOL account, then
 * `sync_native`), so the same code runs on a surfnet and on devnet.
 */
import {
  findAssociatedTokenPda,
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

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

/** Anchor's instruction discriminators (anchor/idls/cp_amm.json). */
const SWAP2 = [65, 75, 63, 76, 235, 91, 91, 136];
const CREATE_POSITION = [48, 215, 197, 153, 96, 203, 180, 133];
const ADD_LIQUIDITY = [181, 157, 89, 67, 143, 182, 52, 72];

/** `swap2`'s modes: the whole amount or nothing, or as much as the pool's price range takes. */
export const SWAP_EXACT_IN = 0;
export const SWAP_PARTIAL_FILL = 1;

const U64_MAX = 0xffff_ffff_ffff_ffffn;

/** A Bench token and its pool (from the token's launch record). */
export type PoolRef = { mint: Address; pool: Address };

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

/** The pool's own accounts every instruction here names. */
async function poolAccounts(ref: PoolRef) {
  const encoder = getAddressEncoder();
  const pool = encoder.encode(ref.pool);
  return {
    tokenAVault: await damm(
      text("token_vault"),
      encoder.encode(ref.mint),
      pool
    ),
    tokenBVault: await damm(
      text("token_vault"),
      encoder.encode(WSOL_MINT_ADDRESS),
      pool
    ),
    poolAuthority: await damm(text("pool_authority")),
    eventAuthority: await damm(text("__event_authority")),
  };
}

/** A trader's two token accounts: their associated ones for the token and for wrapped SOL. */
export async function findTraderAccounts(
  wallet: Address,
  mint: Address
): Promise<{ tokens: Address; wsol: Address }> {
  const associated = async (of: Address) =>
    (
      await findAssociatedTokenPda({
        owner: wallet,
        mint: of,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )[0];
  return {
    tokens: await associated(mint),
    wsol: await associated(WSOL_MINT_ADDRESS),
  };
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

/** The System Program's transfer of `lamports` from `from`'s wallet to `to`. */
export function getTransferInstruction(input: {
  from: TransactionSigner;
  to: Address;
  lamports: bigint;
}): Instruction {
  return {
    // Instruction 2, then the lamports.
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      signing(input.from, AccountRole.WRITABLE_SIGNER),
      writable(input.to),
    ],
    data: bytes(
      new Uint8Array([2, 0, 0, 0]),
      getU64Encoder().encode(input.lamports)
    ),
  };
}

/**
 * One `swap2` on the pool between the trader's two token accounts: `amount`
 * of SOL in for a buy, of tokens in for a sell. With no minimum out: for
 * tests on a pool nobody else trades.
 */
export async function getSwapInstruction(
  ref: PoolRef,
  input: {
    trader: TransactionSigner;
    side: "buy" | "sell";
    amount: bigint;
    mode?: typeof SWAP_EXACT_IN | typeof SWAP_PARTIAL_FILL;
  }
): Promise<Instruction> {
  const { trader, side, amount } = input;
  const pool = await poolAccounts(ref);
  const accounts = await findTraderAccounts(trader.address, ref.mint);
  const [from, to] =
    side === "buy"
      ? [accounts.wsol, accounts.tokens]
      : [accounts.tokens, accounts.wsol];
  return {
    programAddress: DAMM_V2_PROGRAM_ADDRESS,
    accounts: [
      readonly(pool.poolAuthority),
      writable(ref.pool),
      writable(from),
      writable(to),
      writable(pool.tokenAVault),
      writable(pool.tokenBVault),
      readonly(ref.mint),
      readonly(WSOL_MINT_ADDRESS),
      signing(trader, AccountRole.READONLY_SIGNER),
      readonly(TOKEN_PROGRAM_ADDRESS),
      readonly(TOKEN_PROGRAM_ADDRESS),
      // No referral account: Anchor's placeholder for an optional account
      // left out is the program itself.
      readonly(DAMM_V2_PROGRAM_ADDRESS),
      readonly(pool.eventAuthority),
      readonly(DAMM_V2_PROGRAM_ADDRESS),
    ],
    data: bytes(
      new Uint8Array(SWAP2),
      getU64Encoder().encode(amount),
      getU64Encoder().encode(0n),
      new Uint8Array([input.mode ?? SWAP_EXACT_IN])
    ),
  };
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
  const pool = await poolAccounts(ref);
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
