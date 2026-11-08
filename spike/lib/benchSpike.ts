import crypto from "crypto";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  derivePoolAddress,
  derivePoolAuthority,
  derivePositionAddress,
  derivePositionNftAccount,
  deriveTokenVaultAddress,
} from "@meteora-ag/cp-amm-sdk";
import { DAMM_V2_PROGRAM_ID } from "./env";

/** The devnet test program (spike/program), deployed at Bench's devnet program ID. */
export const BENCH_SPIKE_PROGRAM_ID = new PublicKey(
  "5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t"
);
/** Bench's devnet DAMM v2 dynamic config (Meteora, 2026-11-08). */
export const BENCH_DEVNET_CONFIG = new PublicKey(
  "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu"
);
export const POOL_CREATOR_SEED = "damm_pool_creator";

export const poolCreatorPda = (): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from(POOL_CREATOR_SEED)],
    BENCH_SPIKE_PROGRAM_ID
  )[0];

export const DAMM_EVENT_AUTHORITY = PublicKey.findProgramAddressSync(
  [Buffer.from("__event_authority")],
  DAMM_V2_PROGRAM_ID
)[0];

/** Anchor instruction discriminator: sha256("global:<name>")[0..8]. */
const discriminator = (name: string) =>
  crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);

const u64 = (x: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
};
const u128 = (x: bigint) => {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(x & ((1n << 64n) - 1n));
  b.writeBigUInt64LE(x >> 64n, 8);
  return b;
};

/** Mirrors `LaunchTestParams` in spike/program/programs/bench_spike/src/lib.rs (Borsh order). */
export interface LaunchTestParams {
  /** The 27-byte DAMM v2 base fee as encoded by the SDK. */
  baseFee: number[];
  sqrtMinPrice: bigint;
  sqrtMaxPrice: bigint;
  liquidity: bigint;
  presaleAmount: bigint;
  presaleMinOut: bigint;
  anchorLiquidity: bigint;
}

export interface LaunchTestAccounts {
  pool: PublicKey;
  position: PublicKey;
  positionNftAccount: PublicKey;
  tokenAVault: PublicKey;
  tokenBVault: PublicKey;
  ownerTokenA: PublicKey;
  ownerWsol: PublicKey;
}

/** The future addresses of a config pool for `mint`: predictable before the launch. */
export function configPoolAddresses(
  mint: PublicKey,
  owner: PublicKey,
  positionNft: PublicKey,
  config = BENCH_DEVNET_CONFIG
): LaunchTestAccounts {
  const pool = derivePoolAddress(config, mint, NATIVE_MINT);
  return {
    pool,
    position: derivePositionAddress(positionNft),
    positionNftAccount: derivePositionNftAccount(positionNft),
    tokenAVault: deriveTokenVaultAddress(mint, pool),
    tokenBVault: deriveTokenVaultAddress(NATIVE_MINT, pool),
    ownerTokenA: getAssociatedTokenAddressSync(mint, owner),
    ownerWsol: getAssociatedTokenAddressSync(NATIVE_MINT, owner),
  };
}

/** `bench_spike::launch_test`: pool through the config (PDA-signed) + presale swap + anchor lock. */
export function launchTestInstruction(args: {
  payer: PublicKey;
  owner: PublicKey;
  positionNft: PublicKey;
  mint: PublicKey;
  params: LaunchTestParams;
  config?: PublicKey;
}): { ix: TransactionInstruction; accounts: LaunchTestAccounts } {
  if (args.params.baseFee.length !== 27)
    throw new Error("baseFee must be 27 bytes");
  const config = args.config ?? BENCH_DEVNET_CONFIG;
  const acc = configPoolAddresses(
    args.mint,
    args.owner,
    args.positionNft,
    config
  );
  const p = args.params;
  const data = Buffer.concat([
    discriminator("launch_test"),
    Buffer.from(p.baseFee),
    u128(p.sqrtMinPrice),
    u128(p.sqrtMaxPrice),
    u128(p.liquidity),
    u64(p.presaleAmount),
    u64(p.presaleMinOut),
    u128(p.anchorLiquidity),
  ]);
  const w = (pubkey: PublicKey, isSigner = false) => ({
    pubkey,
    isSigner,
    isWritable: true,
  });
  const r = (pubkey: PublicKey) => ({
    pubkey,
    isSigner: false,
    isWritable: false,
  });
  // Same order as the `LaunchTest` accounts struct.
  const keys = [
    w(args.payer, true),
    w(args.owner, true),
    r(poolCreatorPda()),
    w(args.positionNft, true),
    w(acc.positionNftAccount),
    r(config),
    r(derivePoolAuthority()),
    w(acc.pool),
    w(acc.position),
    r(args.mint),
    r(NATIVE_MINT),
    w(acc.tokenAVault),
    w(acc.tokenBVault),
    w(acc.ownerTokenA),
    w(acc.ownerWsol),
    r(TOKEN_PROGRAM_ID),
    r(TOKEN_PROGRAM_ID),
    r(TOKEN_2022_PROGRAM_ID),
    r(SystemProgram.programId),
    r(DAMM_EVENT_AUTHORITY),
    r(DAMM_V2_PROGRAM_ID),
  ];
  return {
    ix: new TransactionInstruction({
      programId: BENCH_SPIKE_PROGRAM_ID,
      keys,
      data,
    }),
    accounts: acc,
  };
}
