import crypto from "crypto";
import {
  AccountMeta,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  CollectFeeMode,
  derivePoolAddress,
  derivePoolAuthority,
  derivePositionAddress,
  derivePositionNftAccount,
  deriveTokenVaultAddress,
} from "@meteora-ag/cp-amm-sdk";
import { DAMM_V2_PROGRAM_ID } from "./env";
import type { Wallets } from "./flows";
import { ClientData, encodeClientData } from "./passkey";
import {
  ANCHOR_DIVISOR,
  DOC_FEE,
  Template,
  U32_MAX,
  big,
  bn,
  curveTokensOut,
  docBaseFee,
} from "./template";
import type { Ctx, Sent } from "./tx";

/** The devnet test program (spike/program), deployed at Bench's devnet program ID. */
export const BENCH_SPIKE_PROGRAM_ID = new PublicKey(
  "5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t"
);
/** Bench's devnet DAMM v2 dynamic config (Meteora, 2026-11-08). */
export const BENCH_DEVNET_CONFIG = new PublicKey(
  "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu"
);
/** The test program's treasury stand-in: the spike's `bench` wallet. */
export const BENCH_TREASURY = new PublicKey(
  "hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t"
);
export const POOL_CREATOR_SEED = "damm_pool_creator";
export const PULL_KEYS_SEED = "pull_keys";

export const poolCreatorPda = (): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from(POOL_CREATOR_SEED)],
    BENCH_SPIKE_PROGRAM_ID
  )[0];

/** The owner's pull keys (registered passkeys) in the test program. */
export const pullKeysPda = (owner: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync(
    [Buffer.from(PULL_KEYS_SEED), owner.toBuffer()],
    BENCH_SPIKE_PROGRAM_ID
  )[0];

export const DAMM_EVENT_AUTHORITY = PublicKey.findProgramAddressSync(
  [Buffer.from("__event_authority")],
  DAMM_V2_PROGRAM_ID
)[0];

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest();
/** Anchor instruction discriminator: sha256("global:<name>")[0..8]. */
const discriminator = (name: string) => sha256(`global:${name}`).subarray(0, 8);

const u64 = (x: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
};
const i64 = (x: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(x);
  return b;
};
const u128 = (x: bigint) => {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(x & ((1n << 64n) - 1n));
  b.writeBigUInt64LE(x >> 64n, 8);
  return b;
};

const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({
  pubkey,
  isSigner,
  isWritable: true,
});
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({
  pubkey,
  isSigner,
  isWritable: false,
});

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

export interface Launch {
  mint: PublicKey;
  nft: Keypair;
  /** Wrap the presale SOL, launch_test, close the WSOL account. */
  ixs: TransactionInstruction[];
  launchIx: TransactionInstruction;
  accounts: LaunchTestAccounts;
  liquidity: bigint;
  anchor: bigint;
}

/** The launch transaction's instructions for `mint`, with the template's range and fees. */
export function buildLaunch(
  ctx: Ctx,
  wallets: Wallets,
  t: Template,
  mint: PublicKey,
  opts: { presale: bigint; anchor: boolean; payer?: PublicKey }
): Launch {
  const payer = opts.payer ?? ctx.payer.publicKey;
  const owner = wallets.owner.publicKey;
  const nft = Keypair.generate();
  const liquidity = big(
    ctx.cpAmm.preparePoolCreationSingleSide({
      tokenAAmount: bn(t.supply),
      minSqrtPrice: bn(t.sqrtMinPrice),
      maxSqrtPrice: bn(t.sqrtMaxPrice),
      initSqrtPrice: bn(t.sqrtMinPrice),
      collectFeeMode: CollectFeeMode.OnlyB,
    })
  );
  const anchor = opts.anchor ? liquidity / ANCHOR_DIVISOR : 0n;
  // Tier 0 fee (1.5%) rounded up, then 1% slippage on the curve's output.
  const fee =
    (opts.presale * BigInt(DOC_FEE.cliffFeeNumerator) + 999_999_999n) /
    1_000_000_000n;
  const minOut =
    opts.presale > 0n
      ? (curveTokensOut(t, opts.presale - fee) * 99n) / 100n
      : 0n;
  const { ix, accounts } = launchTestInstruction({
    payer,
    owner,
    positionNft: nft.publicKey,
    mint,
    params: {
      baseFee: docBaseFee(U32_MAX).data,
      sqrtMinPrice: t.sqrtMinPrice,
      sqrtMaxPrice: t.sqrtMaxPrice,
      liquidity,
      presaleAmount: opts.presale,
      presaleMinOut: minOut,
      anchorLiquidity: anchor,
    },
  });
  // Exactly the presale: unlike a customizable pool (01: a 1-lamport WSOL
  // minimum), creation through the config takes no WSOL (script 12).
  const wrap =
    opts.presale > 0n
      ? [
          SystemProgram.transfer({
            fromPubkey: owner,
            toPubkey: accounts.ownerWsol,
            lamports: opts.presale,
          }),
          createSyncNativeInstruction(accounts.ownerWsol),
        ]
      : [];
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(
      payer,
      accounts.ownerWsol,
      owner,
      NATIVE_MINT
    ),
    ...wrap,
    ix,
    createCloseAccountInstruction(accounts.ownerWsol, owner, owner),
  ];
  return { mint, nft, ixs, launchIx: ix, accounts, liquidity, anchor };
}

/** CU a top-level program consumed, from its "consumed X of Y" log line. */
export function consumedBy(sent: Sent, programId: PublicKey): number {
  const prefix = `Program ${programId.toBase58()} consumed `;
  const line = sent.logs.find((l) => l.startsWith(prefix));
  return line ? Number(line.slice(prefix.length).split(" ")[0]) : NaN;
}

/** Upgradeable program: executable flag, then the program-data header (slot, upgrade authority). */
export async function programInfo(
  ctx: Ctx,
  programId: PublicKey
): Promise<{
  executable: boolean;
  programData: PublicKey | null;
  slot: number;
  authority: PublicKey | null;
}> {
  const account = await ctx.connection.getAccountInfo(programId, "confirmed");
  if (!account || account.data.length < 36) {
    return { executable: false, programData: null, slot: 0, authority: null };
  }
  // UpgradeableLoaderState::Program { programdata_address }: u32 tag 2, then 32 bytes.
  const programData = new PublicKey(account.data.subarray(4, 36));
  // ::ProgramData { slot, upgrade_authority_address: Option<Pubkey> }: u32 tag 3, u64, option.
  const header = await ctx.connection.getAccountInfo(programData, {
    commitment: "confirmed",
    dataSlice: { offset: 0, length: 45 },
  });
  if (!header) {
    return {
      executable: account.executable,
      programData,
      slot: 0,
      authority: null,
    };
  }
  const slot = Number(header.data.readBigUInt64LE(4));
  const authority =
    header.data[12] === 1 ? new PublicKey(header.data.subarray(13, 45)) : null;
  return { executable: account.executable, programData, slot, authority };
}

// ---------------------------------------------------------------- pull keys

export interface PullKeysState {
  owner: PublicKey;
  keys: Buffer[];
  pullCounter: bigint;
}

const PULL_KEYS_DISCRIMINATOR = sha256("account:PullKeys").subarray(0, 8);

/** `PullKeys`: 8 discriminator, 32 owner, 4 × 33 keys, 1 key count, 8 pull counter, 1 bump. */
export function decodePullKeys(data: Buffer): PullKeysState {
  if (!data.subarray(0, 8).equals(PULL_KEYS_DISCRIMINATOR))
    throw new Error("not a PullKeys account");
  const owner = new PublicKey(data.subarray(8, 40));
  const count = data[40 + 33 * 4];
  const keys = Array.from({ length: Math.min(count, 4) }, (_, i) =>
    Buffer.from(data.subarray(40 + 33 * i, 40 + 33 * (i + 1)))
  );
  const pullCounter = data.readBigUInt64LE(40 + 33 * 4 + 1);
  return { owner, keys, pullCounter };
}

export async function fetchPullKeys(
  ctx: Ctx,
  owner: PublicKey
): Promise<PullKeysState | null> {
  const info = await ctx.connection.getAccountInfo(
    pullKeysPda(owner),
    "confirmed"
  );
  return info ? decodePullKeys(info.data) : null;
}

/** `register_pull_key`: needs the passkey's proof (secp256r1 instruction) directly before it. */
export function registerPullKeyInstruction(args: {
  payer: PublicKey;
  owner: PublicKey;
  key: Buffer;
  expiresAt: bigint;
  clientData: ClientData;
}): TransactionInstruction {
  if (args.key.length !== 33) throw new Error("key must be 33 bytes");
  return new TransactionInstruction({
    programId: BENCH_SPIKE_PROGRAM_ID,
    keys: [
      w(args.payer, true),
      r(args.owner, true),
      w(pullKeysPda(args.owner)),
      r(SYSVAR_INSTRUCTIONS_PUBKEY),
      r(SystemProgram.programId),
    ],
    data: Buffer.concat([
      discriminator("register_pull_key"),
      args.key,
      i64(args.expiresAt),
      encodeClientData(args.clientData),
    ]),
  });
}

/** `close_pull_keys`: test-only reset (the test admin closes the owner's pull keys). */
export function closePullKeysInstruction(args: {
  payer: PublicKey;
  owner: PublicKey;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: BENCH_SPIKE_PROGRAM_ID,
    keys: [w(args.payer, true), r(args.owner), w(pullKeysPda(args.owner))],
    data: discriminator("close_pull_keys"),
  });
}

/** Mirrors `PullTestParams` (Borsh order). */
export interface PullTestParams {
  expiresAt: bigint;
  clientData: ClientData;
  removeMinA: bigint;
  removeMinB: bigint;
  restartLiquidity: bigint;
  restartMaxA: bigint;
}

/** `pull_test`: the passkey check, then the whole pull as CPIs. Same account order as `PullTest`. */
export function pullTestInstruction(args: {
  payer: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
  accounts: LaunchTestAccounts;
  params: PullTestParams;
}): TransactionInstruction {
  const a = args.accounts;
  const p = args.params;
  return new TransactionInstruction({
    programId: BENCH_SPIKE_PROGRAM_ID,
    keys: [
      w(args.payer, true),
      w(args.owner, true),
      w(pullKeysPda(args.owner)),
      r(SYSVAR_INSTRUCTIONS_PUBKEY),
      w(BENCH_TREASURY),
      r(derivePoolAuthority()),
      w(a.pool),
      w(a.position),
      r(a.positionNftAccount),
      w(a.tokenAVault),
      w(a.tokenBVault),
      r(args.mint),
      r(NATIVE_MINT),
      w(a.ownerTokenA),
      w(a.ownerWsol),
      r(TOKEN_PROGRAM_ID),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
      r(DAMM_EVENT_AUTHORITY),
      r(DAMM_V2_PROGRAM_ID),
    ],
    data: Buffer.concat([
      discriminator("pull_test"),
      i64(p.expiresAt),
      encodeClientData(p.clientData),
      u64(p.removeMinA),
      u64(p.removeMinB),
      u128(p.restartLiquidity),
      u64(p.restartMaxA),
    ]),
  });
}
